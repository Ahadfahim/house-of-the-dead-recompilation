import {
  MessageType,
  NEUTRAL_INPUT,
  decodeInput,
  decodeJsonPayload,
  encodeInput,
  encodeMessage,
  isAudioConfigPayload,
  isErrorPayload,
  isRolePayload,
  isRosterPayload,
  isVideoConfigPayload,
  type Message,
  type RolePayload,
  type RosterPayload,
} from '@hod1/shared';
import { GuestViewer } from './guest/viewer';
import { HostStreamer } from './host/streamer';
import { InputController } from './input/controller';
import type { EmittedInput } from './input/state';
import { Connection, type ConnState } from './net/connection';
import { createSession, NotInDiscordError, type DiscordParticipant, type SessionProvider } from './net/session';
import { CompositeSurface, LocalCrosshair } from './overlay/local';
import { SlotOverlay } from './overlay/crosshair';
import { runtimeOptions, type RuntimeOption } from './runtime/registry';
import { emptyFileList, pickGameFolder } from './runtime/source';
import type { RuntimeAdapter } from './runtime/types';
import { Ui } from './ui';

type Hello = { hasRuntime: boolean; runtimeLabel?: string };

/**
 * Ties everything together.
 *  - Host (the first participant that brings a runtime): runs the game, captures its canvas
 *    (with per-slot crosshairs), encodes and sends A/V; applies guest input to slot 2.
 *  - Guest (slot 2): decodes the stream, draws its own crosshair locally, sends input.
 *  - Spectators: decode and watch.
 */
export class App {
  private readonly ui = new Ui();
  private session: SessionProvider | null = null;
  private conn: Connection | null = null;
  private audioContext: AudioContext | null = null;
  private runtime: RuntimeAdapter | null = null;
  private hello: Hello = { hasRuntime: false };
  private streamer: HostStreamer | null = null;
  private composite: CompositeSurface | null = null;
  private viewer: GuestViewer | null = null;
  private displayCanvas: HTMLCanvasElement | null = null;
  private gameSize: { width: number; height: number } | null = null;
  private readonly overlay = new SlotOverlay();
  private readonly local = new LocalCrosshair(
    () => this.displayCanvas,
    () => this.gameSize,
  );
  private role: RolePayload | null = null;
  private roster: RosterPayload | null = null;
  private discord: DiscordParticipant[] = [];
  private hosting = false;
  private inputSeq = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly input = new InputController({
    target: this.ui.viewport,
    getCanvas: () => this.displayCanvas,
    getGameSize: () => this.gameSize,
    onInput: (input) => this.onLocalInput(input),
    isEnabled: () => this.hosting || this.role?.role === 'guest',
  });

  async run(): Promise<void> {
    window.addEventListener('pagehide', () => this.dispose());
    this.ui.setStatus('connecting to Discord…');
    this.ui.showMessage('Starting', ['Connecting to Discord…']);
    try {
      this.session = await createSession();
    } catch (error) {
      this.ui.setStatus('not connected', 'bad');
      if (error instanceof NotInDiscordError) {
        this.ui.showMessage('Open this inside Discord', [
          'This Activity needs the Discord Embedded App SDK. Launch it from a voice channel.',
          'For local development use the dev server (npm run dev) and open two tabs with ?user=alice and ?user=bob.',
        ]);
      } else {
        this.ui.showMessage('Could not sign in', [(error as Error).message], 'warn');
      }
      return;
    }
    this.ui.setStatus('signed in', 'ok');
    this.session.onParticipants((list) => {
      this.discord = list;
      this.renderRoster();
    });
    this.showChooser();
  }

  // ---- start screen ---------------------------------------------------------------------

  private showChooser(note?: string): void {
    const identity = this.session!.identity;
    this.ui.showCard((card) => {
      const h = document.createElement('h1');
      h.textContent = 'House of the Dead co-op';
      const who = document.createElement('p');
      who.className = 'who';
      who.textContent = `Signed in as ${identity.name}`;
      card.append(h, who);
      if (identity.mode === 'dev') {
        const dev = document.createElement('p');
        dev.className = 'warnline';
        dev.textContent = `INSECURE DEV identity "${identity.userId}" in instance "${identity.instanceId}" (no Discord checks).`;
        card.append(dev);
      }
      if (note !== undefined) {
        const n = document.createElement('p');
        n.className = 'warnline';
        n.textContent = note;
        card.append(n);
      }
      const intro = document.createElement('p');
      intro.textContent =
        'One player hosts: the game runs in the host’s browser from their own local files and is streamed to the others. ' +
        'The host plays Player 1, the first guest Player 2, everyone else watches.';
      card.append(intro);
      const actions = document.createElement('div');
      actions.className = 'actions';
      for (const option of runtimeOptions()) actions.append(this.optionButton(option));
      const join = document.createElement('button');
      join.className = 'secondary';
      join.textContent = 'Join without a runtime';
      const small = document.createElement('small');
      small.textContent = 'Play as Player 2 if the host has a free slot, otherwise watch.';
      join.append(small);
      join.addEventListener('click', () => void this.begin(null));
      actions.append(join);
      card.append(actions);
    });
  }

  private optionButton(option: RuntimeOption): HTMLButtonElement {
    const button = document.createElement('button');
    button.className = option.isFixture ? 'secondary' : 'primary';
    button.textContent = option.available ? `Host: ${option.label}` : `Host: ${option.label} (unavailable)`;
    const small = document.createElement('small');
    small.textContent = option.available ? option.description : (option.unavailableReason ?? 'unavailable');
    button.append(small);
    button.disabled = !option.available;
    button.addEventListener('click', () => void this.begin(option));
    return button;
  }

  private async begin(option: RuntimeOption | null): Promise<void> {
    // Everything here runs inside the click: file picker and AudioContext both need the gesture.
    let runtime: RuntimeAdapter | null = null;
    let hello: Hello = { hasRuntime: false };
    try {
      let source = null;
      if (option !== null && option.needsFolder) {
        source = await pickGameFolder();
        if (source === null) return;
      }
      const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.audioContext = ctx;
      void ctx.resume().catch(() => undefined);
      ctx.addEventListener('statechange', () => this.updateAudioHint());
      if (option !== null) {
        this.ui.showMessage('Loading', [`Loading ${option.label}…`]);
        runtime = option.create();
        await runtime.load(source ?? emptyFileList(), { audioContext: ctx });
        hello = { hasRuntime: true, runtimeLabel: runtime.info.label };
      }
    } catch (error) {
      runtime?.dispose();
      void this.audioContext?.close().catch(() => undefined);
      this.audioContext = null;
      this.showChooser(`Could not start: ${(error as Error).message}`);
      return;
    }
    this.runtime = runtime;
    this.hello = hello;
    this.armAudioGesture();
    this.input.attach();
    this.local.observe();
    this.ui.showMessage('Connecting', ['Joining the room…']);
    this.conn = new Connection({
      getUrl: () => this.session!.getWsUrl(),
      hello: () => this.hello,
      onMessage: (m) => this.onMessage(m),
      onState: (s, d) => this.onConnState(s, d),
    });
    this.conn.start();
    this.statsTimer = setInterval(() => this.renderStats(), 500);
  }

  // ---- connection -----------------------------------------------------------------------

  private onConnState(state: ConnState, detail?: string): void {
    switch (state) {
      case 'connecting':
        this.ui.setStatus('connecting…', 'warn');
        break;
      case 'open':
        this.ui.setStatus('connected', 'ok');
        this.ui.log('info', 'connected to the game server');
        this.streamer?.announce();
        break;
      case 'reconnecting':
        this.input.reset();
        this.ui.setStatus(`reconnecting: ${detail ?? ''}`, 'warn');
        this.ui.log('warn', `connection lost: ${detail ?? ''}`);
        break;
      case 'closed':
        this.ui.setStatus(detail ?? 'disconnected', 'bad');
        this.ui.log('error', `disconnected: ${detail ?? ''}`);
        this.ui.showMessage('Disconnected', [detail ?? 'The connection was closed.'], 'warn');
        break;
    }
  }

  private onMessage(message: Message): void {
    try {
      this.handle(message);
    } catch (error) {
      this.ui.log('error', `bad message type ${message.type}: ${(error as Error).message}`);
    }
  }

  private handle(message: Message): void {
    switch (message.type) {
      case MessageType.Role: {
        const body = decodeJsonPayload(message);
        if (!isRolePayload(body)) return;
        this.enqueue(() => this.applyRole(body));
        return;
      }
      case MessageType.Roster: {
        const body = decodeJsonPayload(message);
        if (!isRosterPayload(body)) return;
        const previousGuestId = this.roster?.members.find((m) => m.slot === 2)?.userId ?? null;
        this.roster = body;
        // Input is stateful in the runtime. If the guest disappears while holding
        // a button, there can be no pointer/key release frame from that client. A
        // spectator may be promoted directly into slot 2 in the same roster update.
        const nextGuestId = body.members.find((m) => m.slot === 2)?.userId ?? null;
        if (this.hosting && previousGuestId !== null && nextGuestId !== previousGuestId) {
          this.runtime?.setInput(2, { ...NEUTRAL_INPUT });
          this.overlay.setInput(2, { ...NEUTRAL_INPUT });
        }
        for (const slot of [1, 2] as const) this.overlay.setActive(slot, body.members.some((m) => m.slot === slot));
        this.renderRoster();
        return;
      }
      case MessageType.VideoConfig: {
        const body = decodeJsonPayload(message);
        if (!this.hosting && isVideoConfigPayload(body)) void this.ensureViewer()?.configureVideo(body);
        return;
      }
      case MessageType.AudioConfig: {
        const body = decodeJsonPayload(message);
        if (!this.hosting && isAudioConfigPayload(body)) void this.ensureViewer()?.configureAudio(body);
        return;
      }
      case MessageType.VideoChunk:
        if (!this.hosting) this.viewer?.onVideoChunk(message);
        return;
      case MessageType.AudioChunk:
        if (!this.hosting) this.viewer?.onAudioChunk(message);
        return;
      case MessageType.KeyframeRequest:
        this.streamer?.requestKeyframe();
        return;
      case MessageType.Input: {
        // Only the host receives these; the server already stamped the sender's slot.
        if (!this.hosting || this.runtime === null) return;
        const record = decodeInput(message);
        if (record.slot === 1 || record.slot === 2) {
          this.runtime.setInput(record.slot, record);
          this.overlay.setInput(record.slot, record);
        }
        return;
      }
      case MessageType.Error: {
        const body = decodeJsonPayload(message);
        if (isErrorPayload(body)) this.ui.log('warn', `server: ${body.code}: ${body.message}`);
        return;
      }
      default:
        return;
    }
  }

  /** Role changes start/stop async work; run them one at a time, in order. */
  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => {
      this.ui.log('error', `role change failed: ${(error as Error).message}`);
    });
  }

  private async applyRole(role: RolePayload): Promise<void> {
    if (this.disposed) return;
    const previous = this.role;
    this.role = role;
    this.ui.setRole(role.role, role.slot);
    this.ui.log('info', `role: ${role.role}, slot ${role.slot}`);
    if (role.role === 'host') {
      if (this.runtime === null) {
        this.ui.log('error', 'elected host but no runtime is loaded');
      } else if (!this.hosting) {
        await this.startHosting(this.runtime);
      }
    } else {
      if (this.hosting) await this.stopHosting();
      const viewer = this.ensureViewer();
      if (viewer !== null && previous !== null && previous.hostUserId !== role.hostUserId) viewer.reset();
      if (role.hostUserId === null) this.showWaiting('Waiting for a host with a game runtime to join…');
      else if (previous?.hostUserId !== role.hostUserId) this.showWaiting('Waiting for the host’s video…');
    }
    this.updateInputMode();
  }

  // ---- hosting --------------------------------------------------------------------------

  private async startHosting(runtime: RuntimeAdapter): Promise<void> {
    const ctx = this.audioContext;
    if (ctx === null) return;
    this.viewer?.dispose();
    this.viewer = null;

    let display = runtime.getCanvas();
    if (runtime.setOverlay !== undefined) {
      // The runtime paints crosshairs itself, on its own canvas, via the hook.
      runtime.setOverlay(this.overlay.paint);
    } else {
      this.composite = new CompositeSurface(display, this.overlay.paint);
      this.composite.start();
      display = this.composite.canvas;
    }
    this.displayCanvas = display;
    this.gameSize = { width: runtime.info.width, height: runtime.info.height };
    this.ui.mount(display);
    this.overlay.setActive(1, true);

    const statusSource = runtime as RuntimeAdapter & {
      onStatus?: (listener: (text: string) => void) => (() => void) | void;
    };
    const unsubStatus =
      typeof statusSource.onStatus === 'function'
        ? statusSource.onStatus((text) => {
            this.ui.showMessage('Starting game', [text]);
            this.ui.log('info', `runtime: ${text}`);
          })
        : undefined;
    try {
      await runtime.start();
    } catch (error) {
      if (typeof unsubStatus === 'function') unsubStatus();
      this.composite?.stop();
      this.composite = null;
      runtime.setOverlay?.(null);
      await runtime.stop().catch(() => undefined);
      this.ui.showMessage('Cannot start runtime', [(error as Error).message], 'warn');
      this.ui.log('error', `runtime start failed: ${(error as Error).message}`);
      return;
    }
    if (typeof unsubStatus === 'function') unsubStatus();

    const streamer = new HostStreamer({
      canvas: display,
      audioContext: ctx,
      audioNode: runtime.getAudioNode(),
      send: (frame) => this.conn?.send(frame) ?? false,
      bufferedAmount: () => this.conn?.bufferedAmount ?? 0,
      log: (level, message) => this.ui.log(level, message),
      beforeCapture: () => this.composite?.draw(),
    });
    try {
      await streamer.start();
    } catch (error) {
      streamer.stop();
      await runtime.stop();
      this.ui.showMessage('Cannot host the stream', [(error as Error).message], 'warn');
      this.ui.log('error', `hosting failed: ${(error as Error).message}`);
      return;
    }
    this.streamer = streamer;
    this.hosting = true;
    this.ui.hideOverlay();
    this.ui.log('info', `hosting ${runtime.info.label}`);
  }

  private async stopHosting(): Promise<void> {
    this.hosting = false;
    this.streamer?.stop();
    this.streamer = null;
    this.composite?.stop();
    this.composite = null;
    this.runtime?.setOverlay?.(null);
    await this.runtime?.stop();
    this.displayCanvas = null;
    this.ui.log('info', 'stopped hosting');
  }

  // ---- viewing --------------------------------------------------------------------------

  private ensureViewer(): GuestViewer | null {
    if (this.viewer !== null) return this.viewer;
    const ctx = this.audioContext;
    if (ctx === null) return null;
    const viewer = new GuestViewer({
      audioContext: ctx,
      requestKeyframe: () => {
        this.conn?.send(encodeMessage({ type: MessageType.KeyframeRequest }));
      },
      log: (level, message) => this.ui.log(level, message),
      onFirstFrame: () => this.ui.hideOverlay(),
      onSize: (width, height) => {
        this.gameSize = { width, height };
        this.local.redraw();
      },
    });
    this.viewer = viewer;
    this.displayCanvas = viewer.canvas;
    this.gameSize = { width: viewer.canvas.width, height: viewer.canvas.height };
    this.ui.mount(viewer.canvas, this.local.canvas);
    this.local.redraw();
    return viewer;
  }

  private showWaiting(text: string): void {
    this.ui.showMessage('Waiting', [text]);
  }

  // ---- input ----------------------------------------------------------------------------

  private updateInputMode(): void {
    const slot: 1 | 2 | null = this.hosting ? 1 : this.role?.role === 'guest' ? 2 : null;
    this.ui.setCursorHidden(slot !== null);
    this.local.setSlot(this.hosting ? null : slot);
    if (slot === null) this.input.reset();
  }

  private onLocalInput({ state, edges }: EmittedInput): void {
    if (this.hosting) {
      // The host's own input goes straight to slot 1, locally.
      this.runtime?.setInput(1, state);
      this.overlay.setInput(1, state);
      return;
    }
    if (this.role?.role === 'guest') {
      // Instant local crosshair, then the edge event to the host. The slot is stamped by the server.
      this.local.update(state);
      this.conn?.send(
        encodeInput(state, { seq: ++this.inputSeq, timestamp: Math.round(performance.now()), edges }),
      );
    }
  }

  // ---- audio gate -----------------------------------------------------------------------

  private armAudioGesture(): void {
    const resume = (): void => {
      void this.audioContext?.resume().catch(() => undefined);
    };
    for (const type of ['pointerdown', 'keydown'] as const) {
      window.addEventListener(type, resume, { capture: true });
    }
    this.updateAudioHint();
  }

  private updateAudioHint(): void {
    const ctx = this.audioContext;
    if (ctx === null) return;
    if (ctx.state !== 'running' && this.conn?.isOpen === true) this.ui.setStatus('connected - click to enable audio', 'warn');
  }

  // ---- rendering ------------------------------------------------------------------------

  private renderRoster(): void {
    const connected = new Set(this.roster?.members.map((m) => m.userId) ?? []);
    const missing = this.discord.filter((p) => !connected.has(p.id)).map((p) => p.name);
    let note = `${connected.size} connected to the game server.`;
    if (this.discord.length > 0) note += ` Discord lists ${this.discord.length} in this Activity.`;
    if (missing.length > 0) note += ` Not connected yet: ${missing.join(', ')}.`;
    this.ui.renderRoster(this.roster, this.session?.identity.userId ?? '', note);
  }

  private renderStats(): void {
    const rtt = this.conn?.rtt;
    const rttText = rtt === null || rtt === undefined ? '-' : `${Math.round(rtt)} ms`;
    if (this.hosting && this.streamer !== null) {
      const s = this.streamer.stats();
      const kb = Math.round((this.conn?.bufferedAmount ?? 0) / 1024);
      this.ui.setStats(
        [
          `HOST  ${this.runtime?.info.label ?? ''}`,
          `encode ${s.codec}  ${s.encodedFps} fps  queue ${s.encodeQueue}  ${s.kbps} kbps  skipped ${s.skipped}`,
          `audio ${s.audio ? 'opus' : 'off'}  ws backlog ${kb} KB  rtt ${rttText}`,
        ].join('\n'),
      );
    } else if (this.viewer !== null) {
      const s = this.viewer.stats();
      this.ui.setStats(
        [
          `rtt ${rttText}  fps ${s.fps}  decode queue ${s.decodeQueue}`,
          `${s.codec}${s.keyframesWaiting ? '  (waiting for keyframe)' : ''}  dropped ${s.droppedVideo}`,
          `audio buffer ${s.audioBufferedMs} ms  underruns ${s.audioUnderruns}`,
        ].join('\n'),
      );
    } else {
      this.ui.setStats(null);
    }
  }

  // ---- teardown -------------------------------------------------------------------------

  /** Release everything: sockets, encoders/decoders, audio nodes, workers, runtime and SDK listeners. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    this.input.detach();
    this.conn?.close();
    this.streamer?.stop();
    this.composite?.stop();
    this.viewer?.dispose();
    this.local.dispose();
    this.runtime?.setOverlay?.(null);
    this.runtime?.dispose();
    this.session?.dispose();
    void this.audioContext?.close().catch(() => undefined);
  }
}
