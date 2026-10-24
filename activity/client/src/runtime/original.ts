import {
  RuntimeUnavailableError,
  type OverlayPainter,
  type PlayerInput,
  type RuntimeAdapter,
  type RuntimeContext,
  type RuntimeInfo,
  type RuntimeSource,
} from './types';

export const DEFAULT_RUNTIME_MODULE_URL = '/runtime/hod1/index.js';
export const DEFAULT_BERRRY_BASE_URL = '/runtime/berrry/';
export const ORIGINAL_RUNTIME_LABEL = 'Original The House of the Dead (1998 PC) on berrry-wine';

export const DEFAULT_ORIGINAL_RUNTIME_INFO: RuntimeInfo = Object.freeze({
  id: 'original',
  label: ORIGINAL_RUNTIME_LABEL,
  isFixture: false,
  width: 640,
  height: 480,
  frameRate: 60,
});

export interface Hod1RuntimeModuleOptions {
  baseUrl?: string | URL;
  container?: HTMLElement;
  query?: Record<string, string>;
  onStatus?: (text: string) => void;
}

export interface Hod1RuntimeInstance extends RuntimeAdapter {
  getMediaStream?(fps?: number): MediaStream | null;
  onStatus?(listener: (text: string) => void): (() => void) | void;
  stats?(): unknown;
}

export interface Hod1RuntimeModule {
  Hod1Runtime?: new (options?: Hod1RuntimeModuleOptions) => Hod1RuntimeInstance;
  hod1RuntimeFactory?: (options?: Hod1RuntimeModuleOptions) => () => Hod1RuntimeInstance;
  createHod1Runtime?: (options?: Hod1RuntimeModuleOptions) => Hod1RuntimeInstance;
}

export interface OriginalRuntimeAdapterOptions extends Hod1RuntimeModuleOptions {
  /** URL of the staged ESM adapter module (defaults to `/runtime/hod1/index.js`). */
  moduleUrl?: string;
  /** Optional override used by unit tests to supply the runtime module without network/Vite import. */
  moduleLoader?: (moduleUrl: string) => Promise<Hod1RuntimeModule>;
}

interface IframeWineAudioOutput {
  getContext?(): AudioContext | null;
  getMediaStream?(): MediaStream | null;
  onOutput?(cb: (out: { context: AudioContext; node: AudioNode }) => void): () => void;
}

function defaultModuleLoader(moduleUrl: string): Promise<Hod1RuntimeModule> {
  const resolved =
    typeof window !== 'undefined' && typeof window.location?.href === 'string'
      ? new URL(moduleUrl, window.location.href).href
      : moduleUrl;
  return import(/* @vite-ignore */ resolved) as Promise<Hod1RuntimeModule>;
}

/**
 * Ensure duck-typed test/fallback sources satisfy `runtime/hod1`'s `FileList.item(i)` or
 * `FileSystemDirectoryHandle.entries()` checks without changing the object identity (`===`).
 */
export function normalizeRuntimeSource(source: RuntimeSource): RuntimeSource {
  if (source === null || typeof source !== 'object') return source;
  const dir = source as FileSystemDirectoryHandle & {
    values?: () => AsyncIterable<FileSystemHandle>;
    entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  };
  if (dir.kind === 'directory') {
    if (typeof dir.entries !== 'function' && typeof dir.values === 'function') {
      const valuesFn = dir.values.bind(dir);
      Object.defineProperty(dir, 'entries', {
        configurable: true,
        enumerable: false,
        value: async function* entries(): AsyncGenerator<[string, FileSystemHandle]> {
          for await (const entry of valuesFn()) {
            if (entry && (entry as FileSystemDirectoryHandle).kind === 'directory') {
              normalizeRuntimeSource(entry as FileSystemDirectoryHandle);
            }
            yield [entry.name, entry];
          }
        },
      });
    }
    return source;
  }
  const list = source as FileList & Record<number, File | undefined>;
  if (typeof list.length === 'number' && typeof list.item !== 'function') {
    Object.defineProperty(list, 'item', {
      configurable: true,
      enumerable: false,
      value: (index: number): File | null => list[index] ?? null,
    });
  }
  return source;
}

function formatLoadError(error: unknown): Error {
  if (error instanceof Error) {
    const details = (error as Error & { details?: unknown }).details;
    if (Array.isArray(details) && details.length > 0) {
      const suffix = details.map(String).join('; ');
      if (!error.message.includes(suffix)) {
        error.message = `${error.message} (${suffix})`;
      }
    }
    return error;
  }
  return new Error(String(error));
}

/**
 * Activity-side `RuntimeAdapter` that dynamically loads the staged `Hod1Runtime` module from
 * `/runtime/hod1/index.js` and configures it against `/runtime/berrry/`.
 *
 * Keeping the import behind `load()` means `activity/` typechecks, tests, and builds cleanly
 * before `runtime/dist` is staged, and immediately runs the real `Hod1Runtime` as soon as
 * `/runtime/hod1/` and `/runtime/berrry/` are served on the same origin.
 */
export class OriginalHod1RuntimeAdapter implements RuntimeAdapter {
  readonly kind = 'original' as const;
  private readonly moduleUrl: string;
  private readonly baseUrl: string | URL;
  private readonly container: HTMLElement | undefined;
  private readonly query: Record<string, string> | undefined;
  private readonly moduleLoader: (moduleUrl: string) => Promise<Hod1RuntimeModule>;
  private readonly statusListeners = new Set<(text: string) => void>();
  private inner: Hod1RuntimeInstance | null = null;
  private innerStatusUnsub: (() => void) | null = null;
  private iframeAudioUnsub: (() => void) | null = null;
  private audioPullEl: HTMLAudioElement | null = null;
  private painter: OverlayPainter | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private _info: RuntimeInfo = DEFAULT_ORIGINAL_RUNTIME_INFO;
  private loadToken = 0;
  private disposed = false;
  private emittingStatus = false;

  constructor(options: OriginalRuntimeAdapterOptions = {}) {
    this.moduleUrl = options.moduleUrl ?? DEFAULT_RUNTIME_MODULE_URL;
    this.baseUrl = options.baseUrl ?? DEFAULT_BERRRY_BASE_URL;
    this.container = options.container;
    this.query = options.query;
    this.moduleLoader = options.moduleLoader ?? defaultModuleLoader;
    if (options.onStatus) {
      this.statusListeners.add(options.onStatus);
    }
  }

  get info(): RuntimeInfo {
    return this.inner?.info ?? this._info;
  }

  onStatus(listener: (text: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async load(source: RuntimeSource, context?: RuntimeContext): Promise<RuntimeInfo> {
    this.assertLive();
    const token = ++this.loadToken;
    const mod = await this.loadModule();
    const instance = this.createInstance(mod);

    if (this.disposed) {
      instance.dispose();
      throw new Error('OriginalHod1RuntimeAdapter: disposed during load()');
    }
    if (token !== this.loadToken) {
      await instance.stop();
      instance.dispose();
      throw new Error('OriginalHod1RuntimeAdapter: stopped during load()');
    }

    if (this.inner && this.inner !== instance) {
      this.innerStatusUnsub?.();
      this.innerStatusUnsub = null;
      this.teardownAudioPull();
      await this.inner.stop();
      this.inner.dispose();
    }

    this.inner = instance;
    if (this.painter !== null) {
      instance.setOverlay?.(this.painter);
    }
    if (typeof instance.onStatus === 'function') {
      const unsub = instance.onStatus((text) => this.emitStatus(text));
      this.innerStatusUnsub = typeof unsub === 'function' ? unsub : null;
    }

    const normalized = normalizeRuntimeSource(source);
    try {
      const loadedInfo =
        context !== undefined
          ? await instance.load(normalized, context)
          : await (instance.load as (s: RuntimeSource) => Promise<RuntimeInfo>)(normalized);
      if (this.disposed) {
        instance.dispose();
        throw new Error('OriginalHod1RuntimeAdapter: disposed during load()');
      }
      if (token !== this.loadToken) {
        await instance.stop();
        throw new Error('OriginalHod1RuntimeAdapter: stopped during load()');
      }
      this._info = loadedInfo ?? instance.info ?? DEFAULT_ORIGINAL_RUNTIME_INFO;
      return this._info;
    } catch (error) {
      if (this.disposed) {
        instance.dispose();
      } else if (token !== this.loadToken) {
        await instance.stop();
      }
      throw formatLoadError(error);
    }
  }

  async start(mountEl?: HTMLElement): Promise<void> {
    this.assertLive();
    if (this.inner === null) {
      throw new Error('OriginalHod1RuntimeAdapter: load() must succeed before start()');
    }
    if (mountEl !== undefined) {
      await (this.inner.start as (el?: HTMLElement) => Promise<void>)(mountEl);
    } else {
      await this.inner.start();
    }
    this.attachIframeAudioPull();
  }

  async stop(): Promise<void> {
    this.loadToken++;
    this.teardownAudioPull();
    if (this.inner === null) return;
    await this.inner.stop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loadToken++;
    this.teardownAudioPull();
    this.innerStatusUnsub?.();
    this.innerStatusUnsub = null;
    this.statusListeners.clear();
    this.painter = null;
    const current = this.inner;
    this.inner = null;
    current?.dispose();
    this.fallbackCanvas?.remove();
    this.fallbackCanvas = null;
  }

  getCanvas(): HTMLCanvasElement {
    if (this.inner !== null) {
      return this.inner.getCanvas();
    }
    if (this.fallbackCanvas === null) {
      if (typeof document === 'undefined') {
        throw new Error('OriginalHod1RuntimeAdapter: load() must run before getCanvas()');
      }
      const canvas = document.createElement('canvas');
      canvas.width = this._info.width;
      canvas.height = this._info.height;
      this.fallbackCanvas = canvas;
    }
    return this.fallbackCanvas;
  }

  getAudioNode(): AudioNode | null {
    return this.inner?.getAudioNode() ?? null;
  }

  getMediaStream(fps?: number): MediaStream | null {
    if (this.inner === null) return null;
    if (typeof this.inner.getMediaStream === 'function') {
      return this.inner.getMediaStream(fps);
    }
    const canvas = this.inner.getCanvas() as HTMLCanvasElement & {
      captureStream?: (frameRate?: number) => MediaStream;
    };
    return typeof canvas?.captureStream === 'function' ? canvas.captureStream(fps) : null;
  }

  setInput(slot: 1 | 2, input: PlayerInput): void {
    if (input.trigger || input.reload || input.start) {
      this.resumeIframeAudio();
    }
    this.inner?.setInput(slot, input);
  }

  setOverlay(painter: OverlayPainter | null): void {
    this.painter = painter;
    this.inner?.setOverlay?.(painter);
  }

  stats(): unknown {
    return this.inner?.stats?.() ?? null;
  }

  /**
   * Chromium's `AudioContext.createMediaStreamSource(stream)` requires an `<audio>` element to
   * pull packets when `stream` originates in another `AudioContext` (the hidden berrry iframe).
   */
  private attachIframeAudioPull(): void {
    this.teardownAudioPull();
    const out = this.findIframeAudioOutput();
    if (!out || typeof out.onOutput !== 'function') return;
    try {
      this.iframeAudioUnsub = out.onOutput(({ context }) => {
        void context?.resume?.().catch(() => undefined);
        const stream = out.getMediaStream?.() ?? null;
        if (!stream || typeof Audio !== 'function') return;
        if (this.audioPullEl === null) {
          this.audioPullEl = new Audio();
          this.audioPullEl.muted = true;
          this.audioPullEl.volume = 0;
        }
        if (this.audioPullEl.srcObject !== stream) {
          this.audioPullEl.srcObject = stream;
        }
        void this.audioPullEl.play().catch(() => undefined);
      });
    } catch {
      // Best-effort bridge helper; never break start().
    }
  }

  private resumeIframeAudio(): void {
    try {
      const out = this.findIframeAudioOutput();
      const ctx = out?.getContext?.();
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().catch(() => undefined);
      }
      if (this.audioPullEl && this.audioPullEl.paused) {
        void this.audioPullEl.play().catch(() => undefined);
      }
    } catch {
      // Ignore cross-frame/teardown races.
    }
  }

  private findIframeAudioOutput(): IframeWineAudioOutput | null {
    if (typeof document === 'undefined') return null;
    try {
      const root = this.container ?? document;
      const frame = root.querySelector('iframe[title="The House of the Dead runtime"]') as HTMLIFrameElement | null;
      const win = frame?.contentWindow as (Window & { WineAudioOutput?: IframeWineAudioOutput }) | null;
      return win?.WineAudioOutput ?? null;
    } catch {
      return null;
    }
  }

  private teardownAudioPull(): void {
    try {
      this.iframeAudioUnsub?.();
    } catch {
      // Ignore.
    }
    this.iframeAudioUnsub = null;
    if (this.audioPullEl !== null) {
      try {
        this.audioPullEl.pause();
        this.audioPullEl.srcObject = null;
      } catch {
        // Ignore.
      }
      this.audioPullEl = null;
    }
  }

  private emitStatus(text: string): void {
    if (this.emittingStatus || this.disposed) return;
    this.emittingStatus = true;
    try {
      for (const listener of this.statusListeners) {
        listener(text);
      }
    } finally {
      this.emittingStatus = false;
    }
  }

  private async loadModule(): Promise<Hod1RuntimeModule> {
    try {
      return await this.moduleLoader(this.moduleUrl);
    } catch (error) {
      throw new RuntimeUnavailableError(
        `runtimeUnavailable: could not load the original HOD1 runtime bundle from ${this.moduleUrl} ` +
          `(${(error as Error)?.message ?? String(error)}). Build and stage runtime/dist first (bash scripts/build-runtime.sh).`,
      );
    }
  }

  private createInstance(mod: Hod1RuntimeModule): Hod1RuntimeInstance {
    const opts: Hod1RuntimeModuleOptions = {
      baseUrl: this.baseUrl,
      ...(this.container !== undefined ? { container: this.container } : {}),
      ...(this.query !== undefined ? { query: this.query } : {}),
      onStatus: (text: string) => this.emitStatus(text),
    };
    if (typeof mod.Hod1Runtime === 'function') {
      return new mod.Hod1Runtime(opts);
    }
    if (typeof mod.createHod1Runtime === 'function') {
      return mod.createHod1Runtime(opts);
    }
    if (typeof mod.hod1RuntimeFactory === 'function') {
      return mod.hod1RuntimeFactory(opts)();
    }
    throw new RuntimeUnavailableError(
      `runtimeUnavailable: module ${this.moduleUrl} does not export Hod1Runtime or hod1RuntimeFactory`,
    );
  }

  private assertLive(): void {
    if (this.disposed) {
      throw new Error('OriginalHod1RuntimeAdapter: disposed');
    }
  }
}

export function createOriginalRuntime(options: OriginalRuntimeAdapterOptions = {}): OriginalHod1RuntimeAdapter {
  return new OriginalHod1RuntimeAdapter(options);
}

export function originalRuntimeFactory(
  options: OriginalRuntimeAdapterOptions = {},
): () => OriginalHod1RuntimeAdapter {
  return () => new OriginalHod1RuntimeAdapter(options);
}
