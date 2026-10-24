import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { MessageType, decodeMessage, encodeJsonMessage, type RolePayload } from '@hod1/shared';

/** Shared state for the module fakes below (vi.mock factories are hoisted above the imports). */
const h = vi.hoisted(() => ({
  conns: [] as Array<{
    opts: { hello: () => { hasRuntime: boolean }; onMessage: (m: unknown) => void; onState: (s: string, d?: string) => void };
    closed: boolean;
  }>,
  streamers: [] as Array<{ start: () => Promise<void>; stop: () => void; stopped: number }>,
  streamerStart: (): Promise<void> => Promise.resolve(),
  loaders: [] as Array<{ loads: number }>,
  loadImpl: null as null | ((signal: AbortSignal | undefined) => Promise<unknown>),
  viewers: 0,
  uiCalls: [] as Array<{ method: string; args: unknown[] }>,
  composites: [] as Array<{ stopped: number }>,
}));

vi.mock('../src/ui', () => ({
  Ui: class {
    viewport = {};
    constructor() {
      return new Proxy(this, {
        get: (target, prop: string) => {
          if (prop in target) return (target as unknown as Record<string, unknown>)[prop];
          return (...args: unknown[]) => void h.uiCalls.push({ method: prop, args });
        },
      });
    }
  },
}));
vi.mock('../src/input/controller', () => ({
  InputController: class {
    attach(): void {}
    detach(): void {}
    reset(): void {}
  },
}));
vi.mock('../src/overlay/local', () => ({
  LocalCrosshair: class {
    canvas = {};
    observe(): void {}
    dispose(): void {}
    setSlot(): void {}
    redraw(): void {}
    update(): void {}
  },
  CompositeSurface: class {
    canvas = {};
    stopped = 0;
    constructor() {
      h.composites.push(this);
    }
    start(): void {}
    draw(): void {}
    stop(): void {
      this.stopped++;
    }
  },
}));
vi.mock('../src/host/streamer', () => ({
  HostStreamer: class {
    stopped = 0;
    constructor() {
      h.streamers.push(this);
    }
    start(): Promise<void> {
      return h.streamerStart();
    }
    stop(): void {
      this.stopped++;
    }
    announce(): void {}
    requestKeyframe(): void {}
    stats(): unknown {
      return { codec: '', encodedFps: 0, encodeQueue: 0, kbps: 0, skipped: 0, audio: false };
    }
  },
}));
vi.mock('../src/guest/viewer', () => ({
  GuestViewer: class {
    canvas = { width: 640, height: 480 };
    constructor() {
      h.viewers++;
    }
    dispose(): void {}
    reset(): void {}
    stats(): unknown {
      return {};
    }
  },
}));
vi.mock('../src/net/connection', () => ({
  Connection: class {
    closed = false;
    isOpen = true;
    bufferedAmount = 0;
    rtt = null;
    constructor(readonly opts: (typeof h.conns)[number]['opts']) {
      h.conns.push(this);
    }
    start(): void {}
    send(): boolean {
      return true;
    }
    close(): void {
      this.closed = true;
    }
  },
}));
vi.mock('../src/net/session', () => ({
  createSession: async () => {
    throw new Error('not used');
  },
  NotInDiscordError: class extends Error {},
}));
vi.mock('../src/runtime/registry', () => ({ runtimeOptions: () => [] }));
vi.mock('../src/hosted', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hosted')>();
  return {
    ...actual,
    HostedGameLoader: class {
      loads = 0;
      constructor() {
        h.loaders.push(this);
      }
      async prepare(): Promise<void> {}
      async load(_onProgress: unknown, signal?: AbortSignal): Promise<unknown> {
        this.loads++;
        return h.loadImpl!(signal);
      }
    },
  };
});

import { HostedAssetsError } from '../src/hosted';
import { App } from '../src/app';
import type { OverlayPainter, RuntimeAdapter, RuntimeInfo } from '../src/runtime/types';
import type { RuntimeOption } from '../src/runtime/registry';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface FakeRuntime extends RuntimeAdapter {
  load: Mock<() => Promise<RuntimeInfo>>;
  start: Mock<() => Promise<void>>;
  stop: Mock<() => Promise<void>>;
  dispose: Mock<() => void>;
  setOverlay?: Mock<(painter: OverlayPainter | null) => void>;
}
function fakeRuntime(overlay = true): FakeRuntime {
  const info = { id: 'fake', label: 'Fake game', isFixture: false, width: 640, height: 480, frameRate: 30 };
  const runtime = {
    info,
    load: vi.fn(async () => info),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
    getCanvas: () => ({}) as HTMLCanvasElement,
    getAudioNode: () => null,
    setInput: vi.fn(),
  } as unknown as FakeRuntime;
  if (overlay) runtime.setOverlay = vi.fn();
  return runtime;
}

function option(factory: () => RuntimeAdapter): RuntimeOption {
  return {
    id: 'original',
    label: 'Fake game',
    description: '',
    needsFolder: false,
    isFixture: false,
    available: true,
    create: factory,
  };
}

const HOST: RolePayload = { role: 'host', slot: 1, userId: 'me', hostUserId: 'me' };
const GUEST: RolePayload = { role: 'guest', slot: 2, userId: 'me', hostUserId: 'other' };

function sendRole(conn: (typeof h.conns)[number], role: RolePayload): void {
  conn.opts.onMessage(decodeMessage(encodeJsonMessage(MessageType.Role, role)));
}

const calls = (method: string): unknown[][] => h.uiCalls.filter((c) => c.method === method).map((c) => c.args);

let apps: App[] = [];

/** A started hosted ("Play") session, joined but not yet given a role. */
async function playSession(factory: () => RuntimeAdapter): Promise<{ app: App; conn: (typeof h.conns)[number] }> {
  const app = new App();
  apps.push(app);
  (app as unknown as { session: unknown }).session = {
    identity: { userId: 'me', name: 'Me', mode: 'dev', instanceId: 'i' },
    getWsUrl: async () => 'ws://test',
    onParticipants: () => undefined,
    dispose: () => undefined,
  };
  await (app as unknown as { beginHosted(o: RuntimeOption): Promise<void> }).beginHosted(option(factory));
  return { app, conn: h.conns.at(-1)! };
}

const readyLoad = async (): Promise<unknown> => ({
  source: {},
  manifest: {},
  stats: { downloadedBytes: 0, cachedBytes: 0, cacheStored: 0, cacheEvicted: 0, cacheNote: null },
});

beforeEach(() => {
  h.conns.length = 0;
  h.streamers.length = 0;
  h.loaders.length = 0;
  h.composites.length = 0;
  h.uiCalls.length = 0;
  h.viewers = 0;
  h.streamerStart = () => Promise.resolve();
  h.loadImpl = readyLoad;
  vi.stubGlobal('AudioContext', class {
    state = 'running';
    resume = async (): Promise<void> => undefined;
    close = async (): Promise<void> => undefined;
    addEventListener(): void {}
  });
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined });
});

afterEach(() => {
  for (const app of apps) app.dispose();
  apps = [];
  vi.unstubAllGlobals();
});

const hasRuntimeOf = (conn: (typeof h.conns)[number]): boolean => conn.opts.hello().hasRuntime;

describe('hosted happy path', () => {
  it('elected host downloads once, starts the runtime and streams', async () => {
    const runtime = fakeRuntime();
    const { conn } = await playSession(() => runtime);
    expect(h.loaders[0]!.loads).toBe(0);
    sendRole(conn, HOST);
    await flush();
    expect(h.loaders[0]!.loads).toBe(1);
    expect(runtime.load).toHaveBeenCalledTimes(1);
    expect(runtime.start).toHaveBeenCalledTimes(1);
    expect(h.streamers).toHaveLength(1);
    expect(h.conns).toHaveLength(1);
  });

  it('a guest never downloads or creates a runtime', async () => {
    const create = vi.fn(() => fakeRuntime());
    const { conn } = await playSession(create);
    sendRole(conn, GUEST);
    await flush();
    expect(h.loaders[0]!.loads).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect(h.viewers).toBe(1);
  });

  it('a transient reconnect during the download keeps downloading and still hosts', async () => {
    const gate = deferred<unknown>();
    h.loadImpl = () => gate.promise;
    const runtime = fakeRuntime();
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    conn.opts.onState('reconnecting', 'lost');
    conn.opts.onState('open');
    sendRole(conn, HOST); // the server repeats the role on the new socket
    await flush();
    gate.resolve(await readyLoad());
    await flush();
    expect(h.loaders[0]!.loads).toBe(1);
    expect(runtime.start).toHaveBeenCalledTimes(1);
    expect(h.streamers).toHaveLength(1);
    expect(h.streamers[0]!.stopped).toBe(0);
  });
});

describe('cancellation of pending hosted work', () => {
  it('terminal socket closure aborts a blocked download immediately and boots nothing later', async () => {
    let signal: AbortSignal | undefined;
    const gate = deferred<unknown>();
    // A transfer that ignores the abort signal, like paused responses: it only settles when released.
    h.loadImpl = (s) => ((signal = s), gate.promise);
    const create = vi.fn(() => fakeRuntime());
    const { app, conn } = await playSession(create);
    sendRole(conn, HOST);
    await flush();
    expect(signal?.aborted).toBe(false);

    conn.opts.onState('closed', 'this account connected from another tab');
    expect(signal?.aborted).toBe(true); // synchronously, with the role queue still blocked

    gate.resolve(await readyLoad());
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(h.streamers).toHaveLength(0);
    expect((app as unknown as { runtime: unknown }).runtime).toBeNull();
    expect(h.conns).toHaveLength(1); // a stale session must not reconnect
  });

  it('a guest role aborts the download outside the blocked queue and shows the viewer', async () => {
    let signal: AbortSignal | undefined;
    const gate = deferred<unknown>();
    h.loadImpl = (s) => {
      signal = s;
      s?.addEventListener('abort', () => gate.reject(new HostedAssetsError('aborted', 'cancelled')));
      return gate.promise;
    };
    const create = vi.fn(() => fakeRuntime());
    const { conn } = await playSession(create);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    expect(signal?.aborted).toBe(true);
    await flush();
    expect(h.viewers).toBe(1);
    expect(create).not.toHaveBeenCalled();
    expect(h.streamers).toHaveLength(0);
    expect(h.conns).toHaveLength(1); // aborting for a newer role is not a failure: stay capable
    expect(hasRuntimeOf(conn)).toBe(true);
  });

  it('a download that finishes after the role was lost creates no runtime and starts no streamer', async () => {
    const gate = deferred<unknown>();
    h.loadImpl = () => gate.promise; // ignores the signal entirely
    const create = vi.fn(() => fakeRuntime());
    const { conn } = await playSession(create);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    gate.resolve(await readyLoad());
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(h.streamers).toHaveLength(0);
  });

  it('a replaced connection voids the download of the old one', async () => {
    const gate = deferred<unknown>();
    let signal: AbortSignal | undefined;
    h.loadImpl = (s) => ((signal = s), gate.promise);
    const create = vi.fn(() => fakeRuntime());
    const { app, conn } = await playSession(create);
    sendRole(conn, HOST);
    await flush();
    (app as unknown as { connect(): void }).connect();
    expect(signal?.aborted).toBe(true);
    gate.resolve(await readyLoad());
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(h.streamers).toHaveLength(0);
  });

  it('a runtime still loading when the connection closes is disposed at once and never installed', async () => {
    const runtime = fakeRuntime();
    const loaded = deferred<RuntimeInfo>();
    runtime.load.mockImplementation(() => loaded.promise);
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(runtime.load).toHaveBeenCalledTimes(1);

    conn.opts.onState('closed', 'replaced');
    expect(runtime.dispose).toHaveBeenCalled(); // immediately, not when load settles

    loaded.resolve(runtime.info);
    await flush();
    expect(runtime.start).not.toHaveBeenCalled();
    expect((app as unknown as { runtime: unknown }).runtime).toBeNull();
    expect(h.streamers).toHaveLength(0);
  });

  it('a role lost while the runtime is starting boots no encoders afterwards', async () => {
    const runtime = fakeRuntime();
    const started = deferred();
    runtime.start.mockImplementation(() => started.promise);
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    started.resolve();
    await flush();
    expect(h.streamers).toHaveLength(0);
    expect(runtime.stop).toHaveBeenCalled();
    expect(h.viewers).toBe(1);
  });

  it('encoders still booting when the connection closes are stopped immediately and the runtime released', async () => {
    const runtime = fakeRuntime();
    const booted = deferred();
    h.streamerStart = () => booted.promise;
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(h.streamers).toHaveLength(1);

    conn.opts.onState('closed', 'replaced');
    expect(h.streamers[0]!.stopped).toBeGreaterThan(0);

    booted.resolve();
    await flush();
    expect(runtime.dispose).toHaveBeenCalled();
    expect((app as unknown as { hosting: boolean }).hosting).toBe(false);
    expect((app as unknown as { streamer: unknown }).streamer).toBeNull();
    expect(h.conns).toHaveLength(1);
  });

  it('terminal closure of a running host stops streaming and disposes the runtime', async () => {
    const runtime = fakeRuntime();
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect((app as unknown as { hosting: boolean }).hosting).toBe(true);
    conn.opts.onState('closed', 'replaced');
    await flush();
    expect(h.streamers[0]!.stopped).toBeGreaterThan(0);
    expect(runtime.dispose).toHaveBeenCalled();
    expect((app as unknown as { hosting: boolean }).hosting).toBe(false);
  });

  it('a queued guest role does not recreate the viewer or hide the disconnect message after a terminal close', async () => {
    const runtime = fakeRuntime();
    const started = deferred();
    runtime.start.mockImplementation(() => started.promise);
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush(); // the role queue is blocked on runtime.start()
    sendRole(conn, GUEST); // queued behind it
    conn.opts.onState('closed', 'this account connected from another tab');
    h.uiCalls.length = 0;

    started.resolve();
    await flush();
    expect(h.viewers).toBe(0);
    expect(calls('showMessage')).toHaveLength(0); // "Disconnected" stays on screen
    expect(calls('mount')).toHaveLength(0);
  });

  it('a queued guest role on the live connection still shows the viewer', async () => {
    const runtime = fakeRuntime();
    const started = deferred();
    runtime.start.mockImplementation(() => started.promise);
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    started.resolve();
    await flush();
    expect(h.viewers).toBe(1);
    expect(calls('showMessage').some((a) => a[0] === 'Waiting')).toBe(true);
  });

  it('a stale host release keeps the display canvas of a guest viewer created meanwhile', async () => {
    const runtime = fakeRuntime();
    const started = deferred();
    runtime.start.mockImplementation(() => started.promise);
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    // A VideoConfig from the new host reaches ensureViewer() while the old start() is pending.
    const internals = app as unknown as {
      ensureViewer(): { canvas: unknown } | null;
      displayCanvas: unknown;
    };
    const viewer = internals.ensureViewer()!;
    expect(internals.displayCanvas).toBe(viewer.canvas);

    started.resolve();
    await flush();
    expect(runtime.stop).toHaveBeenCalled(); // the stale release did run
    expect(internals.displayCanvas).toBe(viewer.canvas); // and left the guest's canvas alone
    expect(h.viewers).toBe(1);
  });

  it('does not paint download progress for abandoned work', async () => {
    let progress: ((p: unknown) => void) | undefined;
    const gate = deferred<unknown>();
    h.loadImpl = () => gate.promise;
    const { app, conn } = await playSession(() => fakeRuntime());
    const loader = (app as unknown as { hosted: { loader: { load: (...a: unknown[]) => unknown } } }).hosted.loader;
    const original = loader.load.bind(loader);
    loader.load = (onProgress: unknown, signal: unknown) => ((progress = onProgress as (p: unknown) => void), original(onProgress, signal));
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    h.uiCalls.length = 0;
    progress?.({ filesDone: 1, filesTotal: 2, bytesDone: 1, bytesTotal: 2, cachedBytes: 0 });
    expect(calls('showCard')).toHaveLength(0);
    gate.resolve(await readyLoad());
  });
});

describe('hosting failure releases the role', () => {
  it('runtime.start() failure disposes everything and rejoins without the host capability', async () => {
    const runtime = fakeRuntime(false); // no overlay hook: the app composites crosshairs itself
    runtime.start.mockRejectedValue(new Error('boom'));
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(runtime.stop).toHaveBeenCalled();
    expect(h.composites[0]!.stopped).toBeGreaterThan(0);
    expect(h.streamers).toHaveLength(0);
    expect(conn.closed).toBe(true);
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
    const internals = app as unknown as { runtime: unknown; hosted: unknown; hostFailure: string | null; hosting: boolean };
    expect(internals.runtime).toBeNull();
    expect(internals.hosted).toBeNull();
    expect(internals.hostFailure).toBe('boom');
    expect(internals.hosting).toBe(false);

    // The server then makes this client a guest of the next host: it just watches.
    sendRole(h.conns[1]!, GUEST);
    await flush();
    expect(h.viewers).toBe(1);
    expect(h.loaders[0]!.loads).toBe(1);
  });

  it('streamer.start() failure stops the streamer, clears the overlay, disposes the runtime and reconnects', async () => {
    const runtime = fakeRuntime();
    h.streamerStart = () => Promise.reject(new Error('no VideoEncoder'));
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(h.streamers[0]!.stopped).toBeGreaterThan(0);
    expect(runtime.setOverlay).toHaveBeenLastCalledWith(null);
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
  });

  it('streamer.start() failure also stops the composite surface', async () => {
    const runtime = fakeRuntime(false);
    h.streamerStart = () => Promise.reject(new Error('no VideoEncoder'));
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(h.composites[0]!.stopped).toBeGreaterThan(0);
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(h.conns).toHaveLength(2);
  });

  it('still disposes the runtime and reconnects when runtime.stop() throws during cleanup', async () => {
    const runtime = fakeRuntime();
    runtime.start.mockRejectedValue(new Error('boom'));
    runtime.stop.mockRejectedValue(new Error('stop exploded'));
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
  });

  it('a runtime.load() failure releases the role as before', async () => {
    const runtime = fakeRuntime();
    runtime.load.mockRejectedValue(new Error('bad game data'));
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(runtime.dispose).toHaveBeenCalled();
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
  });

  it('a game-data failure releases the role', async () => {
    h.loadImpl = () => Promise.reject(new HostedAssetsError('integrity', 'x failed its integrity check'));
    const create = vi.fn(() => fakeRuntime());
    const { conn } = await playSession(create);
    sendRole(conn, HOST);
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
  });

  it('a failure that arrives after the work was abandoned does not release the replacement session', async () => {
    const runtime = fakeRuntime();
    const started = deferred();
    runtime.start.mockImplementation(() => started.promise);
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    // The session is replaced (for example by "Try hosting again") while the old start is pending.
    (app as unknown as { connect(): void }).connect();
    const replacement = h.conns.at(-1)!;
    expect(h.conns).toHaveLength(2);

    started.reject(new Error('late failure'));
    await flush();
    expect(h.conns).toHaveLength(2); // no further reconnect
    expect(replacement.closed).toBe(false);
    expect(hasRuntimeOf(replacement)).toBe(true); // the replacement keeps its host capability
    expect((app as unknown as { hostFailure: string | null }).hostFailure).toBeNull();
  });

  it('a stale streamer failure after a guest role does not give up the capability', async () => {
    const runtime = fakeRuntime();
    const booted = deferred();
    h.streamerStart = () => booted.promise;
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    booted.reject(new Error('late encoder failure'));
    await flush();
    expect(h.conns).toHaveLength(1);
    expect(hasRuntimeOf(conn)).toBe(true);
    expect(h.streamers[0]!.stopped).toBeGreaterThan(0);
  });

  it('a terminal close during the failure cleanup does not reconnect or touch the hosting state', async () => {
    const runtime = fakeRuntime();
    runtime.start.mockRejectedValue(new Error('boom'));
    const stopping = deferred();
    runtime.stop.mockImplementation(() => stopping.promise); // slow cleanup
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush(); // start() rejected; failHosting is now waiting on runtime.stop()
    expect(runtime.stop).toHaveBeenCalled();

    conn.opts.onState('closed', 'this account connected from another tab');
    stopping.resolve();
    await flush();

    expect(h.conns).toHaveLength(1); // no new socket taking the room back from the other tab
    const internals = app as unknown as { hosted: unknown; hostFailure: string | null; hello: { hasRuntime: boolean } };
    expect(internals.hosted).not.toBeNull();
    expect(internals.hostFailure).toBeNull();
    expect(internals.hello.hasRuntime).toBe(true);
    expect(calls('showMessage').at(-1)?.[0]).toBe('Disconnected');
    expect(calls('showMessage').some((a) => Array.isArray(a[1]) && a[1].includes('Another player will be asked to host.'))).toBe(false);
  });

  it('a failure with the connection still current reconnects exactly once after a slow cleanup', async () => {
    const runtime = fakeRuntime();
    runtime.start.mockRejectedValue(new Error('boom'));
    const stopping = deferred();
    runtime.stop.mockImplementation(() => stopping.promise);
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(h.conns).toHaveLength(1); // still cleaning up
    stopping.resolve();
    await flush();
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
  });

  it('a throwing runtime.getAudioNode() after the runtime started releases everything and rejoins', async () => {
    const runtime = fakeRuntime(false);
    runtime.getAudioNode = () => {
      throw new Error('no audio node');
    };
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(runtime.start).toHaveBeenCalledTimes(1);
    expect(runtime.stop).toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(h.composites[0]!.stopped).toBeGreaterThan(0);
    expect(h.streamers).toHaveLength(0);
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
    const internals = app as unknown as { runtime: unknown; hosting: boolean; displayCanvas: unknown; hostFailure: string | null };
    expect(internals.runtime).toBeNull();
    expect(internals.hosting).toBe(false);
    expect(internals.displayCanvas).toBeNull();
    expect(internals.hostFailure).toBe('no audio node');
  });

  it('a throw while setting up the host surface (before start) releases everything and rejoins', async () => {
    const runtime = fakeRuntime();
    runtime.getCanvas = () => {
      throw new Error('no canvas');
    };
    const { app, conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(h.streamers).toHaveLength(0);
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
    expect((app as unknown as { hostFailure: string | null }).hostFailure).toBe('no canvas');
  });

  it('a setup throw after the role was lost releases the runtime without giving up the capability', async () => {
    const runtime = fakeRuntime();
    const started = deferred();
    runtime.start.mockImplementation(() => started.promise);
    runtime.getAudioNode = () => {
      throw new Error('late audio failure');
    };
    const { conn } = await playSession(() => runtime);
    sendRole(conn, HOST);
    await flush();
    sendRole(conn, GUEST);
    started.resolve();
    await flush();
    expect(h.conns).toHaveLength(1);
    expect(hasRuntimeOf(conn)).toBe(true);
    expect(runtime.stop).toHaveBeenCalled();
    expect(runtime.dispose).not.toHaveBeenCalled(); // stale: released, not disposed
  });

  it('an unexpected loader abort while the work is current releases hosting instead of stranding the room', async () => {
    const create = vi.fn(() => fakeRuntime());
    h.loadImpl = () => Promise.reject(new HostedAssetsError('aborted', 'unexpected abort'));
    const { app, conn } = await playSession(create);
    sendRole(conn, HOST);
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(h.conns).toHaveLength(2);
    expect(hasRuntimeOf(h.conns[1]!)).toBe(false);
    const internals = app as unknown as { hostFailure: string | null; loadingRuntime: unknown; downloadAbort: unknown };
    expect(internals.hostFailure).toBe('unexpected abort');
    expect(internals.loadingRuntime).toBeNull();
    expect(internals.downloadAbort).toBeNull();
  });

  it('manual diagnostic mode keeps its runtime and does not give up hosting on a start failure', async () => {
    const runtime = fakeRuntime();
    runtime.start.mockRejectedValue(new Error('boom'));
    const app = new App();
    apps.push(app);
    (app as unknown as { session: unknown }).session = {
      identity: { userId: 'me', name: 'Me', mode: 'dev', instanceId: 'i' },
      getWsUrl: async () => 'ws://test',
      onParticipants: () => undefined,
      dispose: () => undefined,
    };
    await (app as unknown as { begin(o: RuntimeOption): Promise<void> }).begin(option(() => runtime));
    const conn = h.conns.at(-1)!;
    expect(hasRuntimeOf(conn)).toBe(true);
    sendRole(conn, HOST);
    await flush();
    expect(h.conns).toHaveLength(1);
    expect(hasRuntimeOf(conn)).toBe(true);
    expect(runtime.dispose).not.toHaveBeenCalled();
    expect(runtime.stop).toHaveBeenCalled();
    expect(calls('showMessage').some((a) => a[0] === 'Cannot start runtime')).toBe(true);
  });
});
