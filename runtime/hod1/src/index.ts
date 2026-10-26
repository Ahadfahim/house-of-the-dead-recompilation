import { MenuHandSync, type MenuHandHost } from './menu-hand.js';
import { collectGameFiles, verifyRequiredFiles, MAIN_EXE, Hod1LoadError, REQUIRED_FILES, type GameFile } from './files.js';
import {
  AIM_MAX,
  type OverlayPainter,
  type PlayerInput,
  type RuntimeAdapter,
  type RuntimeContext,
  type RuntimeInfo,
  type RuntimeSource,
} from './types.js';

export { collectGameFiles, verifyRequiredFiles, Hod1LoadError, REQUIRED_FILES, AIM_MAX };
export type { GameFile, PlayerInput, RuntimeAdapter, RuntimeContext, RuntimeInfo, RuntimeSource, OverlayPainter };

/** App id the adapter registers inside the berrry page (runtime/berrry/patches/0003). */
export const EMBED_APP_ID = 'hod1_local';

const WIDTH = 640;
const HEIGHT = 480;
/** Preferred load address of THOTD.EXE; berrry maps guest virtual address v to GUEST_BASE + v - this. */
const GUEST_IMAGE_BASE = 0x400000;
/** berrry's shared DirectInput mouse queue: 4 header words, a 64-slot ring, 3 overflow words. */
const DI_RING_SLOTS = 64;
const DI_QUEUE_WORDS = 4 + DI_RING_SLOTS + 3;
const START_TIMEOUT_MS = 180_000;
/** Consecutive 250ms polls with an inaccessible runtime frame before start() gives up (~2s). */
const BLOCKED_FRAME_POLLS = 8;

export interface Hod1RuntimeOptions {
  /** URL of the staged berrry bundle directory (runtime/dist/berrry/), same origin as the page. */
  baseUrl?: string | URL;
  /** Element that holds the (invisible) runtime iframe. Defaults to document.body. */
  container?: HTMLElement;
  /** Extra query parameters for the berrry page, e.g. { perf: '' } for WinePerf counters. */
  query?: Record<string, string>;
  /** Status lines from the runtime page while it boots (download/mount/launch progress). */
  onStatus?: (text: string) => void;
}

/** What the runtime page exposes once patches land; every member is optional on purpose. */
interface Hod1Input {
  set(slot: 1 | 2, state: { x?: number; y?: number; trigger?: boolean; start?: boolean; offscreen?: boolean }): unknown;
}
interface WineAudioOutputApi {
  getOutputNode(): AudioNode | null;
  getMediaStream?(): MediaStream | null;
  setMonitor?(on: boolean): void;
  onOutput?(cb: (out: { context: BaseAudioContext; node: AudioNode }) => void): () => void;
}
/** The renderer members the menu-hand sync reads; all are berrry internals, so every one is optional. */
interface BerrryRenderer {
  _mouseX?: number;
  _mouseY?: number;
  wasmMemory?: { buffer: ArrayBufferLike };
  /** The letterboxed picture inside the canvas, in the page's client CSS pixels. */
  getPresentedRectClient?: () => { x: number; y: number; w: number; h: number } | null;
  _queueDirectInputMouseEvent?: (memory: unknown, type: number, data: number) => unknown;
  _signalDirectInputDevice?: (flags: number) => unknown;
}
interface RunningApp { wine?: { running?: boolean; memory?: { buffer: ArrayBufferLike }; renderer?: BerrryRenderer } }
interface BerrryWindow extends Window {
  wineShell?: { runningApps?: RunningApp[]; stopAllApps?: () => unknown };
  RegionMap?: { GUEST_BASE?: number; BASE?: { DI_MOUSE_INPUT_STATE?: number } };
  __wineDirectLaunch?: { launch?: { status?: string } };
  hod1Input?: Hod1Input;
  WineAudioOutput?: WineAudioOutputApi;
  WinePerf?: { snapshot?: () => Record<string, unknown> };
}

/** The iframe element carries the embed registration the patched page reads on load. */
interface EmbedFrame extends HTMLIFrameElement {
  wineEmbeddedApps?: Record<string, unknown>;
  /** For an audio patch that wants to render straight into the Activity's context. */
  hod1AudioContext?: AudioContext;
}

export interface Hod1RuntimeStats {
  crossOriginIsolated: boolean;
  /** Frames copied into getCanvas() per second (host rAF rate). */
  mirrorFps: number;
  /** berrry's own counters when the page runs with ?perf (guestFps = guest presents/s). */
  perf: Record<string, unknown> | null;
  running: boolean;
}

/**
 * Original The House of the Dead (1998 PC, THOTD.EXE) on berrry-wine, behind the Activity's
 * RuntimeAdapter boundary.
 *
 * berrry's page is a full Windows 98 desktop app, so it runs in a same-origin iframe the
 * adapter owns, kept invisible. load() verifies the user's folder and wraps every kept file
 * in a blob: URL; start() registers them in the page as an app (patch 0003) and launches it
 * with `?app=`, so the guest VFS is filled from memory and nothing is uploaded. Each frame,
 * the page's 640x480 game canvas is copied into a host-document canvas, which is what
 * getCanvas() returns and what the Activity shows, captures and letterboxes.
 */
export class Hod1Runtime implements RuntimeAdapter {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx2d: CanvasRenderingContext2D;
  private readonly options: Hod1RuntimeOptions;
  private files: GameFile[] = [];
  private urls: string[] = [];
  private entry: Record<string, unknown> | null = null;
  private audioContext: AudioContext | null = null;
  private frame: EmbedFrame | null = null;
  private raf = 0;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private painter: OverlayPainter | null = null;
  private inputWarned = false;
  private audioOut: GainNode | null = null;
  private audioBridge: AudioNode | null = null;
  private audioUnsub: (() => void) | null = null;
  private focusGuard: (() => void) | null = null;
  private mirrorFrames = 0;
  private mirrorSince = 0;
  private mirrorFps = 0;
  private lastP1MouseX = -1;
  private lastP1MouseY = -1;
  private lastP1MouseDown = false;
  private readonly menuHand = new MenuHandSync(this.menuHandHost());
  private cancelWait: ((reason: Error) => void) | null = null;
  private disposed = false;
  private _info: RuntimeInfo = {
    id: 'original',
    label: 'Original The House of the Dead (1998 PC) on berrry-wine',
    isFixture: false,
    width: WIDTH,
    height: HEIGHT,
    frameRate: 60,
  };

  constructor(options: Hod1RuntimeOptions = {}) {
    this.options = options;
    this.canvas = document.createElement('canvas');
    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Hod1Runtime: no 2D canvas context');
    this.ctx2d = ctx;
    this.clear();
  }

  get info(): RuntimeInfo {
    return this._info;
  }

  /**
   * Verify and index the user's local game folder. Reads directory listings and the two
   * hashed files; every other file stays a File reference until the guest opens it.
   */
  async load(source: RuntimeSource, context: RuntimeContext): Promise<RuntimeInfo> {
    this.assertLive();
    // A running page still reads the previous folder's blob: URLs; drop it first.
    if (this.frame) await this.stop();
    const files = await collectGameFiles(source);
    await verifyRequiredFiles(files);
    this.revokeUrls();
    this.files = files;
    this.audioContext = context?.audioContext ?? null;
    const exe = files.find((f) => f.path.toLowerCase() === MAIN_EXE.toLowerCase());
    if (!exe) throw new Hod1LoadError('missing-file', `${MAIN_EXE} is missing.`, [MAIN_EXE]);
    // berrry names files by their URL's last path segment (app-local DLL lookup, launch
    // progress), so each blob: URL carries its game path in the fragment. fetch() drops
    // the fragment; `url.split('/').pop()` sees GAMEBIOS.DLL instead of a UUID.
    const byLowerPath = new Map<string, { file: GameFile; blobUrl: string }>();
    for (const f of files) {
      const u = URL.createObjectURL(f.file);
      this.urls.push(u);
      const blobUrl = `${u}#/${f.path.split('/').map(encodeURIComponent).join('/')}`;
      byLowerPath.set(f.path.toLowerCase(), { file: f, blobUrl });
    }
    const exeEntry = byLowerPath.get(MAIN_EXE.toLowerCase());
    if (!exeEntry) throw new Hod1LoadError('missing-file', `${MAIN_EXE} is missing.`, [MAIN_EXE]);

    const trackMap: Record<number, string> = {};
    for (let trackNo = 2; trackNo <= 12; trackNo++) {
      const key = `music/track${String(trackNo).padStart(2, '0')}.ogg`;
      const trackEntry = byLowerPath.get(key);
      if (trackEntry) {
        trackMap[trackNo] = trackEntry.blobUrl;
      }
    }

    // The game opens its data relative to the working directory, so the tree mounts at C:\.
    // Sizes let berrry's file policy stream large data on first read (lib/app-files.js);
    // .cfg/.dll/.ini/.pal/.tbl are marked eager so THOTD.CFG and DLLs are resident before
    // Hod1Gamebios.applyConfigOverlay() runs.
    const data = files
      .filter((f) => f !== exe)
      .map((f) => {
        const item = byLowerPath.get(f.path.toLowerCase())!;
        const eager = /\.(?:cfg|dll|ini|pal|tbl)$/i.test(f.path);
        return {
          url: item.blobUrl,
          vfsPath: 'c:\\' + f.path.replace(/\//g, '\\'),
          size: f.file.size,
          ...(eager ? { eager: true } : {}),
        };
      });
    this.entry = {
      // The guest-visible name. Its bytes come from exeUrl (patch 0003), so host.js keeps
      // no URL directory for the EXE and never resolves a sibling DLL through it.
      exe: MAIN_EXE,
      exeUrl: exeEntry.blobUrl,
      label: 'The House of the Dead',
      files: data,
      requiredFiles: true,
      relativeMouse: false,
      // THOTD.EXE uses COMCTL32 only for ordinal 17 (InitCommonControls),
      // implemented by berrry's WAT handlers; no Windows DLL is distributed.
      builtinDlls: ['comctl32.dll'],
      hod1Gamebios: { p1: 5, p2: 6, freePlay: true },
      cdAudio: Object.keys(trackMap).length > 0 ? {
        trackFiles: trackMap,
        firstTrack: 1,
        lastTrack: 12,
        dataTracks: [1],
        drive: 'D',
        volumeLabel: 'HOTD',
      } : undefined,
    };
    return this._info;
  }

  /** Boot the runtime page and launch the game; resolves once the guest is running. */
  async start(): Promise<void> {
    this.assertLive();
    if (!this.entry) throw new Error('Hod1Runtime: load() must succeed before start()');
    if (this.frame) return;
    const base = new URL(this.options.baseUrl ?? new URL('../berrry/', import.meta.url), location.href);
    const pageUrl = new URL('index.html', base.href.endsWith('/') ? base : new URL(base.href + '/'));
    pageUrl.searchParams.set('app', EMBED_APP_ID);
    for (const [k, v] of Object.entries(this.options.query ?? {})) pageUrl.searchParams.set(k, v);
    if (pageUrl.origin !== location.origin) {
      throw new Error(`Hod1Runtime: the berrry bundle must be same-origin (got ${pageUrl.origin})`);
    }

    const frame = document.createElement('iframe') as EmbedFrame;
    frame.title = 'The House of the Dead runtime';
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.allow = 'autoplay; fullscreen';
    // Laid out (so the page keeps rendering) but invisible and inert; getCanvas() is the picture.
    Object.assign(frame.style, {
      position: 'fixed', left: '0', top: '0', width: '960px', height: '720px', border: '0',
      opacity: '0', pointerEvents: 'none', zIndex: '-1',
    });
    frame.wineEmbeddedApps = { [EMBED_APP_ID]: this.entry };
    if (this.audioContext) frame.hod1AudioContext = this.audioContext;
    this.frame = frame;
    this.guardFocus(frame);
    (this.options.container ?? document.body).appendChild(frame);
    frame.src = pageUrl.href;

    try {
      await this.waitForGuest(frame);
    } catch (error) {
      this.teardownFrame();
      throw error;
    }
    this.attachAudio();
    this.mirrorSince = performance.now();
    this.mirrorFrames = 0;
    const tick = (): void => {
      this.raf = requestAnimationFrame(tick);
      this.mirror();
      this.menuHand.tick(performance.now());
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Stop the game and release the runtime page (its guest memory and workers). Files stay loaded. */
  async stop(): Promise<void> {
    this.teardownFrame();
  }

  dispose(): void {
    if (this.disposed) return;
    this.teardownFrame();
    this.revokeUrls();
    this.files = [];
    this.entry = null;
    this.audioOut?.disconnect();
    this.audioOut = null;
    this.audioContext = null;
    this.painter = null;
    this.disposed = true;
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /**
   * Game audio as a node in the Activity's AudioContext, or null while the runtime has no
   * audio output (the unpatched berrry tree exposes none; the hod1-audio patch adds
   * WineAudioOutput). The node is stable for the adapter's life; the bridge behind it is
   * re-made for each start().
   */
  getAudioNode(): AudioNode | null {
    if (!this.audioContext || !this.win()?.WineAudioOutput) return null;
    if (!this.audioOut) this.audioOut = this.audioContext.createGain();
    return this.audioOut;
  }

  setInput(slot: 1 | 2, input: PlayerInput): void {
    const clampedX = Math.min(AIM_MAX, Math.max(0, Number.isFinite(input.aimX) ? input.aimX : AIM_MAX / 2)) / AIM_MAX;
    const clampedY = Math.min(AIM_MAX, Math.max(0, Number.isFinite(input.aimY) ? input.aimY : AIM_MAX / 2)) / AIM_MAX;
    const api = this.win()?.hod1Input;
    if (!api) {
      if (!this.inputWarned) {
        this.inputWarned = true;
        console.warn('[hod1] setInput ignored: this runtime build has no light-gun input (hod1Input arrives with the hod1-2p patch).');
      }
    } else {
      // HOD1 reloads by firing off-screen; the Activity's reload button maps to that.
      api.set(slot, {
        x: clampedX,
        y: clampedY,
        trigger: input.trigger || input.reload,
        start: input.start,
        offscreen: input.reload,
      });
    }

    // Forward P1 pointer movement and primary clicks (trigger && !reload) as DOM MouseEvents
    // to the iframe's #screen canvas so the outer Activity/demo UI can navigate Title ->
    // Main Menu -> Arcade without raw iframe interaction.
    if (slot === 1) {
      const win = this.win() as (BerrryWindow & typeof globalThis) | null;
      const canvas = win?.document?.getElementById('screen') as HTMLCanvasElement | null | undefined;
      if (win && canvas) {
        const canvasRect = canvas.getBoundingClientRect();
        // berrry letterboxes the 4:3 picture inside its canvas, and the aim is a fraction of the
        // picture, so map through the picture rectangle rather than the whole canvas.
        const picture = this.guestApp()?.wine?.renderer?.getPresentedRectClient?.();
        const rect = picture && picture.w > 0 && picture.h > 0
          ? { left: picture.x, top: picture.y, width: picture.w, height: picture.h }
          : canvasRect;
        const width = rect.width > 0 ? rect.width : (canvas.width || WIDTH);
        const height = rect.height > 0 ? rect.height : (canvas.height || HEIGHT);
        const clientX = rect.left + clampedX * width;
        const clientY = rect.top + clampedY * height;
        const primaryDown = Boolean(input.trigger && !input.reload);
        const MouseEventCtor = win.MouseEvent || MouseEvent;
        if (
          clampedX !== this.lastP1MouseX ||
          clampedY !== this.lastP1MouseY ||
          primaryDown !== this.lastP1MouseDown
        ) {
          canvas.dispatchEvent(new MouseEventCtor('mousemove', {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            button: 0,
            buttons: primaryDown ? 1 : 0,
          }));
        }
        if (primaryDown && !this.lastP1MouseDown) {
          canvas.dispatchEvent(new MouseEventCtor('mousedown', {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            button: 0,
            buttons: 1,
          }));
        } else if (!primaryDown && this.lastP1MouseDown) {
          const upInit: MouseEventInit = {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            button: 0,
            buttons: 0,
          };
          canvas.dispatchEvent(new MouseEventCtor('mouseup', upInit));
          win.dispatchEvent(new MouseEventCtor('mouseup', upInit));
        }
        this.lastP1MouseX = clampedX;
        this.lastP1MouseY = clampedY;
        this.lastP1MouseDown = primaryDown;
      }
    }
  }

  setOverlay(painter: OverlayPainter | null): void {
    this.painter = painter;
  }

  /** Diagnostics for demos and tests. */
  stats(): Hod1RuntimeStats {
    const win = this.win();
    let perf: Record<string, unknown> | null = null;
    try {
      perf = win?.WinePerf?.snapshot?.() ?? null;
    } catch {
      perf = null;
    }
    return {
      crossOriginIsolated: !!(win ?? window).crossOriginIsolated,
      mirrorFps: this.mirrorFps,
      perf,
      running: this.guestRunning(),
    };
  }

  // ---- internals -------------------------------------------------------------

  private win(): BerrryWindow | null {
    try {
      return (this.frame?.contentWindow as BerrryWindow | null) ?? null;
    } catch {
      return null;
    }
  }

  private guestApp(): RunningApp | null {
    return this.win()?.wineShell?.runningApps?.[0] ?? null;
  }

  /** Reads and nudges the guest through the page's own memory and renderer; each call is null/no-op until both exist. */
  private menuHandHost(): MenuHandHost {
    return {
      readInt32: (va) => {
        const buffer = this.guestApp()?.wine?.memory?.buffer;
        const base = this.win()?.RegionMap?.GUEST_BASE;
        if (!buffer || typeof base !== 'number') return null;
        const offset = base + va - GUEST_IMAGE_BASE;
        if (offset < 0 || offset + 4 > buffer.byteLength) return null;
        return new DataView(buffer).getInt32(offset, true);
      },
      cursor: () => {
        const r = this.guestApp()?.wine?.renderer;
        return r && Number.isFinite(r._mouseX) && Number.isFinite(r._mouseY) ? { x: r._mouseX as number, y: r._mouseY as number } : null;
      },
      pending: () => {
        const r = this.guestApp()?.wine?.renderer;
        const memory = r?.wasmMemory ?? this.guestApp()?.wine?.memory;
        const diBase = this.win()?.RegionMap?.BASE?.DI_MOUSE_INPUT_STATE;
        if (!memory || typeof diBase !== 'number' || diBase % 4 !== 0) return null;
        if (memory.buffer.byteLength < diBase + DI_QUEUE_WORDS * 4) return null;
        const words = new Int32Array(memory.buffer, diBase, DI_QUEUE_WORDS);
        const shared = typeof SharedArrayBuffer !== 'undefined' && memory.buffer instanceof SharedArrayBuffer;
        const load = (i: number): number => (shared ? Atomics.load(words, i) : words[i] ?? 0);
        // Layout (renderer-input.js): [0,1] GetDeviceState accumulators, [2] head, [3] tail, then the
        // 64-slot ring of packed records (type in the high nibble, 5 = X and 6 = Y over a signed 28-bit
        // delta), then the X/Y/wheel overflow words the game consumes after the ring.
        const head = load(2) >>> 0;
        const tail = load(3) >>> 0;
        const count = (tail - head) >>> 0;
        if (count > DI_RING_SLOTS) return null;
        const x: number[] = [];
        const y: number[] = [];
        for (let i = 0; i < count; i++) {
          const record = load(4 + ((head + i) & (DI_RING_SLOTS - 1)));
          const delta = (record << 4) >> 4;
          const type = record >>> 28;
          if (type === 5) x.push(delta);
          else if (type === 6) y.push(delta);
        }
        const overflowX = load(4 + DI_RING_SLOTS);
        const overflowY = load(5 + DI_RING_SLOTS);
        if (overflowX) x.push(overflowX);
        if (overflowY) y.push(overflowY);
        // The game drains from another thread: if the head moved while we read, the copy is torn.
        if ((load(2) >>> 0) !== head) return null;
        return { x, y };
      },
      queue: (dx, dy) => {
        const r = this.guestApp()?.wine?.renderer;
        const memory = r?.wasmMemory ?? this.guestApp()?.wine?.memory;
        const diBase = this.win()?.RegionMap?.BASE?.DI_MOUSE_INPUT_STATE;
        if (!r?._queueDirectInputMouseEvent || !memory || typeof diBase !== 'number') return;
        // Same steps as berrry's own handleMouseMove: the two GetDeviceState accumulators, then
        // the ordered GetDeviceData records, then wake the device.
        const words = new Int32Array(memory.buffer);
        const index = diBase >>> 2;
        const shared = typeof SharedArrayBuffer !== 'undefined' && memory.buffer instanceof SharedArrayBuffer;
        const add = (i: number, v: number): void => {
          if (shared) Atomics.add(words, i, v | 0);
          else words[i] = ((words[i] ?? 0) + (v | 0)) | 0;
        };
        if (dx) add(index, dx);
        if (dy) add(index + 1, dy);
        if (dx) r._queueDirectInputMouseEvent(memory, 5, dx | 0);
        if (dy) r._queueDirectInputMouseEvent(memory, 6, dy | 0);
        r._signalDirectInputDevice?.(2);
      },
    };
  }

  private guestRunning(): boolean {
    const apps = this.win()?.wineShell?.runningApps;
    return !!apps && apps.some((a) => a?.wine?.running === true);
  }

  private frameDocumentBlocked(frame: HTMLIFrameElement): boolean {
    try {
      return frame.contentDocument === null;
    } catch {
      return true;
    }
  }

  private waitForGuest(frame: EmbedFrame): Promise<void> {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      let lastStatus = '';
      let settled = false;
      let blockedPolls = 0;
      const done = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this.cancelWait = null;
        if (this.statusTimer !== null) clearInterval(this.statusTimer);
        this.statusTimer = null;
        if (error) reject(error);
        else resolve();
      };
      this.cancelWait = (reason: Error) => done(reason);
      this.statusTimer = setInterval(() => {
        if (this.frame !== frame) return done(new Error('Hod1Runtime: stopped during start()'));
        const win = this.win();
        const doc = win?.document;
        const status = doc?.getElementById('status')?.textContent?.trim() ?? '';
        if (status && status !== lastStatus) {
          lastStatus = status;
          this.options.onStatus?.(status);
        }
        if (this.guestRunning()) return done();
        // A same-origin frame always has a document. null (or a throw) for a sustained time means the
        // page was refused (X-Frame-Options / frame-ancestors / CSP, e.g. under Discord's cross-origin
        // top frame), so no status will ever appear: fail now instead of waiting out the full timeout.
        blockedPolls = this.frameDocumentBlocked(frame) ? blockedPolls + 1 : 0;
        if (blockedPolls >= BLOCKED_FRAME_POLLS) {
          return done(new Error(
            'Hod1Runtime: the runtime page could not be loaded in this frame (blocked by a frame policy such as X-Frame-Options or frame-ancestors)',
          ));
        }
        const launch = win?.__wineDirectLaunch?.launch?.status;
        if (launch === 'failed' || launch === 'cancelled') {
          return done(new Error(`Hod1Runtime: the game failed to launch (${status || launch})`));
        }
        if (performance.now() - startedAt > START_TIMEOUT_MS) {
          return done(new Error(`Hod1Runtime: the game did not start within ${START_TIMEOUT_MS / 1000}s (${status})`));
        }
      }, 250);
    });
  }

  /** Copy the page's latest game frame into the host canvas, then let the host paint on it. */
  private mirror(): void {
    const doc = this.win()?.document;
    const src = doc?.getElementById('screen') as HTMLCanvasElement | null | undefined;
    if (src && src.width > 0 && src.height > 0) {
      this.ctx2d.drawImage(src, 0, 0, WIDTH, HEIGHT);
    }
    if (this.painter) {
      this.ctx2d.save();
      try {
        this.painter(this.ctx2d, WIDTH, HEIGHT);
      } finally {
        this.ctx2d.restore();
      }
    }
    this.mirrorFrames++;
    const now = performance.now();
    if (now - this.mirrorSince >= 1000) {
      this.mirrorFps = (this.mirrorFrames * 1000) / (now - this.mirrorSince);
      this.mirrorFrames = 0;
      this.mirrorSince = now;
    }
  }

  /** Route WineAudioOutput (hod1-audio patch) into the Activity's AudioContext. */
  private attachAudio(): void {
    const out = this.win()?.WineAudioOutput;
    const target = this.getAudioNode();
    if (!out || !target || !this.audioContext || !out.onOutput) return;
    const ac = this.audioContext;
    this.audioUnsub = out.onOutput(({ context, node }) => {
      this.audioBridge?.disconnect();
      if (context === ac) {
        node.connect(target);
        this.audioBridge = node;
        return;
      }
      // Different contexts cannot be wired directly; a MediaStream crosses between them.
      const stream = out.getMediaStream?.();
      if (!stream) return;
      const bridge = ac.createMediaStreamSource(stream);
      bridge.connect(target);
      this.audioBridge = bridge;
      out.setMonitor?.(false);
    });
  }

  /**
   * The runtime page focuses its canvas when a game launches. Keyboard and pointer input
   * belong to the host page (the Activity routes them through setInput), so focus that
   * lands on the invisible iframe goes straight back to where it was.
   */
  private guardFocus(frame: HTMLIFrameElement): void {
    let hostFocus: Element | null = document.activeElement;
    const reclaim = (): void => {
      if (this.frame !== frame || document.activeElement !== frame) return;
      try {
        const innerActive = frame.contentDocument?.activeElement as HTMLElement | null | undefined;
        innerActive?.blur?.();
      } catch {
        // ignore
      }
      frame.blur();
      const back =
        hostFocus instanceof HTMLElement &&
        hostFocus !== frame &&
        hostFocus !== document.body &&
        hostFocus.isConnected
          ? hostFocus
          : null;
      if (back) back.focus({ preventScroll: true });
      else window.focus();
    };
    const onFocusIn = (): void => {
      if (document.activeElement !== frame) hostFocus = document.activeElement;
      else reclaim();
    };
    const onBlur = (): void => {
      reclaim();
      setTimeout(reclaim, 0);
    };
    const onFrameLoad = (): void => {
      try {
        frame.contentWindow?.addEventListener('focusin', reclaim, true);
      } catch {
        // ignore
      }
      reclaim();
    };
    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('blur', onBlur);
    frame.addEventListener('load', onFrameLoad);
    this.focusGuard = () => {
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('blur', onBlur);
      frame.removeEventListener('load', onFrameLoad);
      try {
        frame.contentWindow?.removeEventListener('focusin', reclaim, true);
      } catch {
        // ignore
      }
    };
  }

  private teardownFrame(): void {
    this.focusGuard?.();
    this.focusGuard = null;
    this.lastP1MouseX = -1;
    this.lastP1MouseY = -1;
    this.lastP1MouseDown = false;
    this.menuHand.reset();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.statusTimer !== null) clearInterval(this.statusTimer);
    this.statusTimer = null;
    if (this.cancelWait) {
      const cancel = this.cancelWait;
      this.cancelWait = null;
      cancel(new Error('Hod1Runtime: stopped during start()'));
    }
    this.audioUnsub?.();
    this.audioUnsub = null;
    try {
      this.audioBridge?.disconnect();
    } catch {
      // already disconnected
    }
    this.audioBridge = null;
    const frame = this.frame;
    if (frame) {
      try {
        this.win()?.wineShell?.stopAllApps?.();
      } catch {
        // the page is being dropped anyway
      }
    }
    this.frame = null;
    if (frame) {
      frame.src = 'about:blank';
      frame.remove();
    }
    this.clear();
  }

  private revokeUrls(): void {
    for (const u of this.urls) URL.revokeObjectURL(u);
    this.urls = [];
  }

  private clear(): void {
    this.ctx2d.fillStyle = '#000';
    this.ctx2d.fillRect(0, 0, WIDTH, HEIGHT);
  }

  private assertLive(): void {
    if (this.disposed) throw new Error('Hod1Runtime: disposed');
  }
}

/** Factory for the Activity: `registerOriginalRuntime(hod1RuntimeFactory({ baseUrl }))`. */
export function hod1RuntimeFactory(options: Hod1RuntimeOptions = {}): () => Hod1Runtime {
  return () => new Hod1Runtime(options);
}
