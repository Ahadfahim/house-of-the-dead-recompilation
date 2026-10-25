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
import { HostedAssetsError, HostedGameLoader, type DownloadProgress } from './hosted';
import { runtimeOptions, type RuntimeOption } from './runtime/registry';
import { emptyFileList, pickGameFolder } from './runtime/source';
import type { RuntimeAdapter } from './runtime/types';
import { Ui } from './ui';

type Hello = { hasRuntime: boolean; runtimeLabel?: string };

const MB = 1024 * 1024;

/**
 * Ties everything together.
 *  - Host (elected by the server: the earliest-joined participant able to host): runs the game,
 *    captures its canvas (with per-slot crosshairs), encodes and sends A/V; applies guest input
 *    to slot 2. With hosted game data ("Play") a participant only declares that it CAN host; the
 *    game data is downloaded and the runtime started only after the server elects it host.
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
  /** Set by "Play": game data comes from the server and is fetched only if this client is elected host. */
  private hosted: { loader: HostedGameLoader; option: RuntimeOption } | null = null;
  private downloadAbort: AbortController | null = null;
  /**
   * Generation of hosted work (game-data download, runtime load/start, streamer boot). Bumped
   * whenever that work must be abandoned: the role is lost, the connection is replaced or closed
   * for good, hosting failed, or the app is disposed. Every async completion compares the
   * generation it started under, so stale work can never install or start anything.
   */
  private hostGen = 0;
  /** Runtime being loaded (not yet installed); disposed at once when its work is abandoned. */
  private loadingRuntime: RuntimeAdapter | null = null;
  /** Streamer whose encoders are booting (not yet installed). */
  private startingStreamer: HostStreamer | null = null;
  private hostFailure: string | null = null;
  private progressView: { card: HTMLElement; bar: HTMLProgressElement; text: HTMLElement; file: HTMLElement } | null = null;
  private lastProgressPaint = 0;
  private streamer: HostStreamer | null = null;
  private composite: CompositeSurface | null = null;
  private viewer: GuestViewer | null = null;
  private displayCanvas: HTMLCanvasElement | null = null;
  /** The canvas the host path put in displayCanvas (runtime or composite), so only it is cleared on release. */
  private hostCanvas: HTMLCanvasElement | null = null;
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
        'Click Play to join the room. The first player in the room hosts: only their browser downloads the game data ' +
        'from this server (once, then cached) and runs the game, streaming it to everyone else. ' +
        'The host plays Player 1, the first guest Player 2, everyone else watches.';
      card.append(intro);
      const actions = document.createElement('div');
      actions.className = 'actions';
      actions.append(this.playButton());
      const join = document.createElement('button');
      join.className = 'secondary';
      join.textContent = 'Join as viewer only';
      const small = document.createElement('small');
      small.textContent = 'Never hosts and downloads nothing. Player 2 if the host has a free slot, otherwise watch.';
      join.append(small);
      join.addEventListener('click', () => void this.begin(null));
      actions.append(join);
      card.append(actions);

      const dev = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Development options';
      dev.append(summary);
      const devActions = document.createElement('div');
      devActions.className = 'actions';
      for (const option of runtimeOptions()) devActions.append(this.optionButton(option));
      dev.append(devActions);
      card.append(dev);
    });
  }

  private playButton(): HTMLButtonElement {
    const original = runtimeOptions().find((o) => o.id === 'original');
    const button = document.createElement('button');
    button.className = 'primary';
    button.textContent = 'Play';
    const small = document.createElement('small');
    const available = original?.available === true;
    small.textContent = available
      ? 'Joins or creates the room and starts automatically. No folder to pick.'
      : (original?.unavailableReason ?? 'The game runtime is unavailable.');
    button.append(small);
    button.disabled = !available;
    button.addEventListener('click', () => void this.beginHosted(original!));
    return button;
  }

  private optionButton(option: RuntimeOption): HTMLButtonElement {
    const button = document.createElement('button');
    button.className = 'secondary';
    const prefix = option.needsFolder ? 'Host from a local folder' : 'Host';
    button.textContent = option.available ? `${prefix}: ${option.label}` : `${prefix}: ${option.label} (unavailable)`;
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
      const ctx = this.openAudio();
      if (option !== null) {
        this.ui.showMessage('Loading', [`Loading ${option.label}…`]);
        runtime = option.create();
        await runtime.load(source ?? emptyFileList(), { audioContext: ctx });
        hello = { hasRuntime: true, runtimeLabel: runtime.info.label };
      }
    } catch (error) {
      runtime?.dispose();
      this.closeAudio();
      this.showChooser(`Could not start: ${(error as Error).message}`);
      return;
    }
    this.runtime = runtime;
    this.hello = hello;
    this.startSession();
  }

  /**
   * "Play": join the room declaring only that this client CAN host. Nothing is downloaded and no
   * game runs until the server elects this client host (see applyRole), so a room full of players
   * who all click Play still has exactly one host and one download.
   */
  private async beginHosted(option: RuntimeOption): Promise<void> {
    // The AudioContext must be created inside the click gesture, before any await.
    this.openAudio();
    const loader = this.createHostedLoader();
    this.ui.showMessage('Checking game data', ['Contacting the game server…']);
    try {
      await loader.prepare();
    } catch (error) {
      this.closeAudio();
      this.showChooser(hostedErrorText(error));
      return;
    }
    this.hosted = { loader, option };
    this.hello = { hasRuntime: true, runtimeLabel: option.label };
    this.startSession();
  }

  /** A loader that authorizes its game-data requests through the session (a no-op in local dev). */
  private createHostedLoader(): HostedGameLoader {
    const session = this.session;
    const grant = session?.requestAssetGrant?.bind(session);
    return new HostedGameLoader(grant === undefined ? {} : { assetGrant: grant });
  }

  private openAudio(): AudioContext {
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    this.audioContext = ctx;
    void ctx.resume().catch(() => undefined);
    ctx.addEventListener('statechange', () => this.updateAudioHint());
    return ctx;
  }

  private closeAudio(): void {
    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
  }

  private startSession(): void {
    this.armAudioGesture();
    this.input.attach();
    this.local.observe();
    this.ui.showMessage('Connecting', ['Joining the room…']);
    this.connect();
    this.statsTimer = setInterval(() => this.renderStats(), 500);
  }

  /**
   * (Re)open the room connection with the current hello. Events from a replaced connection are
   * ignored. The server treats the new connection as the same participant and re-elects the host
   * from the hello it now carries.
   */
  private connect(): void {
    // A new connection re-earns its role from the server, so work begun under the old one is void.
    this.abandonHostWork('connection replaced');
    const previous = this.conn;
    this.conn = null;
    previous?.close();
    const conn: Connection = new Connection({
      getUrl: () => this.session!.getWsUrl(),
      hello: () => this.hello,
      onMessage: (m) => {
        if (this.conn === conn) this.onMessage(m);
      },
      onState: (s, d) => {
        if (this.conn === conn) this.onConnState(s, d);
      },
    });
    this.conn = conn;
    conn.start();
  }

  // ---- connection -----------------------------------------------------------------------

  private onConnState(state: ConnState, detail?: string): void {
    if (this.disposed) return;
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
        // Terminal (replaced by another tab, room full, protocol error): this page will never
        // regain a role, so stop any pending or running hosted work right now. Forgetting the
        // connection marks it terminal: work still in flight (a failure cleanup awaiting
        // runtime.stop, a queued role change) compares its connection and must not act on it.
        this.abandonHostWork('connection closed');
        this.conn = null;
        this.releaseHostResources(this.runtime, true).catch(() => undefined);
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
        // Losing (or never getting) the host role cancels pending hosted work right here,
        // synchronously, instead of waiting behind it in the role queue.
        if (body.role !== 'host') this.abandonHostWork(`role is now ${body.role}`);
        const gen = this.hostGen;
        const conn = this.conn;
        this.enqueue(() => this.applyRole(body, gen, conn));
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

  private async applyRole(role: RolePayload, gen: number, conn: Connection | null): Promise<void> {
    // A role from a connection that was closed for good or replaced while it waited in the queue
    // is void, whatever the role: it must not recreate a viewer or hide the disconnect message.
    if (this.disposed || this.conn !== conn) return;
    // A host role that was superseded (by a later guest role, a replaced connection, ...) before
    // its turn in the queue must not start anything.
    if (role.role === 'host' && !this.isCurrent(gen)) return;
    const previous = this.role;
    this.role = role;
    this.ui.setRole(role.role, role.slot);
    this.ui.log('info', `role: ${role.role}, slot ${role.slot}`);
    if (role.role === 'host') {
      if (this.runtime === null && this.hosted !== null) await this.loadHostedRuntime(this.hosted, gen);
      if (!this.isCurrent(gen)) {
        this.updateInputMode();
        return;
      }
      if (this.runtime === null) {
        if (this.hosted !== null || this.hostFailure === null) this.ui.log('error', 'elected host but no runtime is loaded');
      } else if (!this.hosting) {
        await this.startHosting(this.runtime, gen);
      }
    } else {
      if (this.hosting) await this.stopHosting();
      if (this.disposed || this.conn !== conn) return; // closed for good while the host side stopped
      const viewer = this.ensureViewer();
      if (viewer !== null && previous !== null && previous.hostUserId !== role.hostUserId) viewer.reset();
      if (role.hostUserId === null) this.showWaiting('Waiting for a host with a game runtime to join…');
      else if (previous?.hostUserId !== role.hostUserId) this.showWaiting('Waiting for the host’s video…');
    }
    this.updateInputMode();
  }

  // ---- hosting --------------------------------------------------------------------------

  private isCurrent(gen: number): boolean {
    return !this.disposed && gen === this.hostGen;
  }

  /**
   * Void every in-flight piece of hosted work and release what it created so far: abort the
   * game-data download, dispose a runtime that is still loading, stop encoders that are still
   * booting. Synchronous and idempotent; it never waits on the role queue. A runtime that is
   * already installed is left to its owner (stopHosting / releaseHostResources).
   */
  private abandonHostWork(reason: string): void {
    const pending = this.downloadAbort !== null || this.loadingRuntime !== null || this.startingStreamer !== null;
    this.hostGen++;
    const abort = this.downloadAbort;
    this.downloadAbort = null;
    const loading = this.loadingRuntime;
    this.loadingRuntime = null;
    const streamer = this.startingStreamer;
    this.startingStreamer = null;
    if (pending) this.ui.log('info', `abandoning pending hosted work: ${reason}`);
    abort?.abort();
    this.quietly('dispose pending runtime', () => loading?.dispose());
    this.quietly('stop pending streamer', () => streamer?.stop());
  }

  /** Run one cleanup step; a throwing step is logged and never prevents the following ones. */
  private quietly(what: string, step: () => unknown): void {
    try {
      step();
    } catch (error) {
      this.ui.log('warn', `${what} failed: ${(error as Error).message}`);
    }
  }

  /**
   * Stop streaming and release the composite surface and overlay hook; optionally dispose the
   * runtime too. Every step is isolated, so a runtime whose stop() throws still gets disposed.
   */
  private async releaseHostResources(runtime: RuntimeAdapter | null, disposeRuntime: boolean): Promise<void> {
    this.hosting = false;
    const streamer = this.streamer;
    this.streamer = null;
    const composite = this.composite;
    this.composite = null;
    this.quietly('stop streamer', () => streamer?.stop());
    this.quietly('stop composite', () => composite?.stop());
    this.quietly('clear overlay', () => runtime?.setOverlay?.(null));
    try {
      await runtime?.stop();
    } catch (error) {
      this.ui.log('warn', `runtime stop failed: ${(error as Error).message}`);
    }
    if (disposeRuntime) {
      this.quietly('dispose runtime', () => runtime?.dispose());
      if (this.runtime === runtime) this.runtime = null;
    }
    // Only the canvas this host showed: a guest viewer created meanwhile owns displayCanvas now.
    if (this.displayCanvas === this.hostCanvas) this.displayCanvas = null;
    this.hostCanvas = null;
  }

  /**
   * Hosting this client was elected for cannot work (game data, runtime start or encoder boot
   * failed). Release everything it created and, for hosted ("Play") sessions, give the host
   * capability back and reconnect so the server elects the next eligible participant. Work that
   * was already abandoned is ignored: it must not release a replacement session.
   */
  private async failHosting(gen: number, title: string, error: unknown, cause: 'load' | 'start'): Promise<void> {
    if (!this.isCurrent(gen)) return;
    const message = hostedErrorText(error);
    const hosted = this.hosted;
    const conn = this.conn;
    this.ui.log('error', `${cause === 'load' ? 'hosted game load' : 'hosting'} failed: ${message}`);
    // Claim the failure: nothing started under this generation may continue.
    this.abandonHostWork('hosting failed');
    await this.releaseHostResources(this.runtime, hosted !== null);
    // Disposed, or the connection was closed for good / replaced while the cleanup awaited: this
    // failure is stale and must neither reconnect nor touch the user-visible state.
    if (this.disposed || this.conn !== conn) return;
    if (hosted === null) {
      // Manual diagnostic mode (picked folder / fixture): the user chose this runtime; keep it.
      this.ui.showMessage(title, [message], 'warn');
      return;
    }
    // A newer session (retry) owns hello now.
    if (this.hosted !== hosted) return;
    this.hostFailure = message;
    this.hosted = null;
    this.hello = { hasRuntime: false };
    this.ui.showMessage(title, [message, 'Another player will be asked to host.'], 'warn');
    this.connect();
  }

  private async startHosting(runtime: RuntimeAdapter, gen: number): Promise<void> {
    const ctx = this.audioContext;
    if (ctx === null) {
      await this.failHosting(gen, 'Cannot host the stream', new Error('Audio is unavailable in this page.'), 'start');
      return;
    }
    // Anything below can throw (runtime hooks, canvas/audio setup, the streamer constructor). All of
    // it sits inside one failure boundary, so a throw can never leave a started runtime or a
    // running composite behind with the room still waiting on this host.
    let title = 'Cannot start runtime';
    let unsubscribe = (): void => undefined;
    let streamer: HostStreamer | null = null;
    try {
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
      this.hostCanvas = display;
      this.gameSize = { width: runtime.info.width, height: runtime.info.height };
      this.ui.mount(display);
      this.overlay.setActive(1, true);

      const statusSource = runtime as RuntimeAdapter & {
        onStatus?: (listener: (text: string) => void) => (() => void) | void;
      };
      const unsubStatus =
        typeof statusSource.onStatus === 'function'
          ? statusSource.onStatus((text) => {
              if (!this.isCurrent(gen)) return;
              this.ui.showMessage('Starting game', [text]);
              this.ui.log('info', `runtime: ${text}`);
            })
          : undefined;
      unsubscribe = (): void => {
        if (typeof unsubStatus === 'function') this.quietly('unsubscribe status', unsubStatus);
      };
      try {
        await runtime.start();
      } catch (error) {
        unsubscribe();
        if (!this.isCurrent(gen)) {
          await this.releaseHostResources(runtime, false);
          return;
        }
        await this.failHosting(gen, 'Cannot start runtime', error, 'start');
        return;
      }
      unsubscribe();
      if (!this.isCurrent(gen)) {
        // Abandoned while the runtime was starting: do not boot encoders for it.
        await this.releaseHostResources(runtime, false);
        return;
      }

      title = 'Cannot host the stream';
      streamer = new HostStreamer({
        canvas: display,
        audioContext: ctx,
        audioNode: runtime.getAudioNode(),
        send: (frame) => this.conn?.send(frame) ?? false,
        bufferedAmount: () => this.conn?.bufferedAmount ?? 0,
        log: (level, message) => this.ui.log(level, message),
        beforeCapture: () => this.composite?.draw(),
      });
      const booting = streamer;
      this.startingStreamer = booting;
      try {
        await booting.start();
      } catch (error) {
        this.quietly('stop streamer', () => booting.stop());
        if (this.startingStreamer === booting) this.startingStreamer = null;
        if (!this.isCurrent(gen)) {
          await this.releaseHostResources(runtime, false);
          return;
        }
        await this.failHosting(gen, 'Cannot host the stream', error, 'start');
        return;
      }
      if (this.startingStreamer === booting) this.startingStreamer = null;
      if (!this.isCurrent(gen)) {
        // Abandoned while the encoders were booting: shut them down again.
        this.quietly('stop streamer', () => booting.stop());
        await this.releaseHostResources(runtime, false);
        return;
      }
      this.streamer = booting;
      this.hosting = true;
      this.ui.hideOverlay();
      this.ui.log('info', `hosting ${runtime.info.label}`);
    } catch (error) {
      // Unexpected throw outside the start()/streamer.start() handlers above.
      unsubscribe();
      const orphan = streamer;
      if (orphan !== null) {
        this.quietly('stop streamer', () => orphan.stop());
        if (this.startingStreamer === orphan) this.startingStreamer = null;
      }
      if (!this.isCurrent(gen)) {
        await this.releaseHostResources(runtime, false);
        return;
      }
      await this.failHosting(gen, title, error, 'start');
    }
  }

  private async stopHosting(): Promise<void> {
    await this.releaseHostResources(this.runtime, false);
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
    const failure = this.hostFailure;
    if (failure === null) {
      this.ui.showMessage('Waiting', [text]);
      return;
    }
    this.ui.showCard((card) => {
      const h = document.createElement('h1');
      h.textContent = 'Waiting';
      const p = document.createElement('p');
      p.textContent = text;
      const warn = document.createElement('p');
      warn.className = 'warnline';
      warn.textContent = `This browser could not load the game: ${failure}`;
      const retry = document.createElement('button');
      retry.className = 'secondary';
      retry.textContent = 'Try hosting again';
      retry.addEventListener('click', () => this.retryHosting());
      card.append(h, p, warn, retry);
    });
  }

  // ---- hosted game data -----------------------------------------------------------------

  /** Download (or restore from cache) the game data and load it into a fresh runtime. Only the elected host gets here. */
  private async loadHostedRuntime(hosted: { loader: HostedGameLoader; option: RuntimeOption }, gen: number): Promise<void> {
    if (!this.isCurrent(gen)) return;
    const ctx = this.audioContext;
    if (ctx === null) {
      await this.failHosting(gen, 'Could not load the game', new Error('Audio is unavailable in this page.'), 'load');
      return;
    }
    const abort = new AbortController();
    this.downloadAbort = abort;
    this.progressView = null;
    let runtime: RuntimeAdapter | null = null;
    let created: RuntimeAdapter | null = null; // never reset: identifies loadingRuntime in finally
    try {
      this.ui.showMessage('Preparing the game', ['You are the host. Getting the game data…']);
      this.ui.log('info', 'elected host: loading hosted game data');
      const { source, stats } = await hosted.loader.load((p) => {
        if (this.isCurrent(gen)) this.showDownloadProgress(p);
      }, abort.signal);
      // Abandoned while downloading: create nothing.
      if (!this.isCurrent(gen) || abort.signal.aborted) return;
      this.ui.log(
        'info',
        `game data ready: ${Math.round(stats.downloadedBytes / MB)} MB downloaded, ${Math.round(stats.cachedBytes / MB)} MB from the browser cache`,
      );
      if (stats.cacheEvicted > 0) this.ui.log('warn', `${stats.cacheEvicted} cached file(s) failed verification and were downloaded again`);
      if (stats.cacheNote !== null) this.ui.log('warn', `game data not cached: ${stats.cacheNote}`);
      this.ui.showMessage('Loading', [`Loading ${hosted.option.label}…`]);
      runtime = created = hosted.option.create();
      this.loadingRuntime = runtime;
      await runtime.load(source, { audioContext: ctx });
      if (!this.isCurrent(gen) || this.loadingRuntime !== runtime) {
        // Abandoned while loading (abandonHostWork already disposed it; dispose is idempotent).
        runtime.dispose();
        runtime = null;
        return;
      }
      this.loadingRuntime = null;
      this.runtime = runtime;
      runtime = null; // installed: owned by this.runtime from here on
      this.hostFailure = null;
    } catch (error) {
      this.quietly('dispose runtime', () => runtime?.dispose());
      runtime = null;
      // Quiet only if this work was really cancelled (our signal fired / generation moved on). An
      // 'aborted' error raised while the work is still current is a failure like any other.
      if (!this.isCurrent(gen) || abort.signal.aborted) return;
      await this.failHosting(gen, 'Could not load the game', error, 'load');
    } finally {
      if (this.downloadAbort === abort) this.downloadAbort = null;
      if (created !== null && this.loadingRuntime === created) this.loadingRuntime = null;
      if (this.isCurrent(gen)) this.progressView = null;
    }
  }

  private retryHosting(): void {
    const original = runtimeOptions().find((o) => o.id === 'original');
    if (original === undefined || !original.available) return;
    this.hostFailure = null;
    this.hosted = { loader: this.createHostedLoader(), option: original };
    this.hello = { hasRuntime: true, runtimeLabel: original.label };
    this.ui.showMessage('Connecting', ['Rejoining the room…']);
    this.connect();
  }

  private showDownloadProgress(p: DownloadProgress): void {
    const nowMs = performance.now();
    const finished = p.filesDone === p.filesTotal;
    if (!finished && nowMs - this.lastProgressPaint < 100) return;
    this.lastProgressPaint = nowMs;
    if (this.progressView === null || !this.progressView.card.isConnected) {
      this.ui.showCard((card) => {
        const h = document.createElement('h1');
        h.textContent = 'Getting the game ready';
        const text = document.createElement('p');
        const bar = document.createElement('progress');
        bar.max = 1;
        const file = document.createElement('small');
        card.append(h, text, bar, file);
        this.progressView = { card, bar, text, file };
      });
    }
    const view = this.progressView!;
    const fromCache = p.cachedBytes > 0 && p.cachedBytes >= p.bytesTotal;
    view.bar.value = p.bytesTotal > 0 ? Math.min(1, p.bytesDone / p.bytesTotal) : 0;
    view.text.textContent =
      `${fromCache ? 'Loading game data from this browser’s cache' : 'Downloading game data (first launch only)'}: ` +
      `${Math.round(p.bytesDone / MB)} of ${Math.round(p.bytesTotal / MB)} MB, ${p.filesDone} of ${p.filesTotal} files`;
    view.file.textContent = p.currentFile ?? '';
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
    this.abandonHostWork('app disposed');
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

function hostedErrorText(error: unknown): string {
  if (error instanceof HostedAssetsError) {
    if (error.code === 'not-configured') {
      return 'This server has no hosted game data. The administrator must configure it, or use the development options.';
    }
    return error.message;
  }
  return (error as Error).message;
}
