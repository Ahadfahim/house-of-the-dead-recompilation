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
const START_TIMEOUT_MS = 180_000;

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
interface RunningApp { wine?: { running?: boolean } }
interface BerrryWindow extends Window {
  wineShell?: { runningApps?: RunningApp[]; stopAllApps?: () => unknown };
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
    const url = (f: GameFile): string => {
      const u = URL.createObjectURL(f.file);
      this.urls.push(u);
      return `${u}#/${f.path.split('/').map(encodeURIComponent).join('/')}`;
    };
    // The game opens its data relative to the working directory, so the tree mounts at C:\.
    // Sizes let berrry's file policy stream large data on first read (lib/app-files.js).
    const data = files
      .filter((f) => f !== exe)
      .map((f) => ({ url: url(f), vfsPath: 'c:\\' + f.path.replace(/\//g, '\\'), size: f.file.size }));
    this.entry = {
      // The guest-visible name. Its bytes come from exeUrl (patch 0003), so host.js keeps
      // no URL directory for the EXE and never resolves a sibling DLL through it.
      exe: MAIN_EXE,
      exeUrl: url(exe),
      label: 'The House of the Dead',
      files: data,
      requiredFiles: true,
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
    const api = this.win()?.hod1Input;
    if (!api) {
      if (!this.inputWarned) {
        this.inputWarned = true;
        console.warn('[hod1] setInput ignored: this runtime build has no light-gun input (hod1Input arrives with the hod1-2p patch).');
      }
      return;
    }
    // HOD1 reloads by firing off-screen; the Activity's reload button maps to that.
    api.set(slot, {
      x: Math.min(AIM_MAX, Math.max(0, input.aimX)) / AIM_MAX,
      y: Math.min(AIM_MAX, Math.max(0, input.aimY)) / AIM_MAX,
      trigger: input.trigger || input.reload,
      start: input.start,
      offscreen: input.reload,
    });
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

  private guestRunning(): boolean {
    const apps = this.win()?.wineShell?.runningApps;
    return !!apps && apps.some((a) => a?.wine?.running === true);
  }

  private waitForGuest(frame: EmbedFrame): Promise<void> {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      let lastStatus = '';
      const done = (error?: Error): void => {
        if (this.statusTimer !== null) clearInterval(this.statusTimer);
        this.statusTimer = null;
        if (error) reject(error);
        else resolve();
      };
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
    const onFocusIn = (): void => {
      if (document.activeElement !== frame) hostFocus = document.activeElement;
    };
    const onBlur = (): void => {
      setTimeout(() => {
        if (this.frame !== frame || document.activeElement !== frame) return;
        const back = hostFocus instanceof HTMLElement && hostFocus !== frame && hostFocus.isConnected ? hostFocus : null;
        if (back) back.focus({ preventScroll: true });
        else window.focus();
      }, 0);
    };
    document.addEventListener('focusin', onFocusIn);
    window.addEventListener('blur', onBlur);
    this.focusGuard = () => {
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('blur', onBlur);
    };
  }

  private teardownFrame(): void {
    this.focusGuard?.();
    this.focusGuard = null;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.statusTimer !== null) clearInterval(this.statusTimer);
    this.statusTimer = null;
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
