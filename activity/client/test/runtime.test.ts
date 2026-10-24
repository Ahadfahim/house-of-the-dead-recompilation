import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIM_MAX, NEUTRAL_INPUT, type PlayerInput } from '@hod1/shared';
import { SLOT_COLORS, SlotOverlay } from '../src/overlay/crosshair';
import {
  DEFAULT_BERRRY_BASE_URL,
  DEFAULT_ORIGINAL_RUNTIME_INFO,
  DEFAULT_RUNTIME_MODULE_URL,
  FIXTURE_LABEL,
  OriginalHod1RuntimeAdapter,
  RuntimeUnavailableError,
  findEntry,
  hasOriginalRuntime,
  isDirectoryHandle,
  normalizeRuntimeSource,
  registerOriginalRuntime,
  resetOriginalRuntime,
  runtimeOptions,
  walkSource,
  type Hod1RuntimeInstance,
  type Hod1RuntimeModuleOptions,
  type OverlayPainter,
  type RuntimeContext,
  type RuntimeInfo,
  type RuntimeSource,
} from '../src/runtime';

function fakeFile(name: string, relativePath?: string): File {
  const file = new File([name], name);
  if (relativePath !== undefined) Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

function fakeFileList(files: File[]): FileList {
  const list: Record<number | string, unknown> = { length: files.length };
  files.forEach((f, i) => (list[i] = f));
  return list as unknown as FileList;
}

interface FakeDir {
  kind: 'directory';
  name: string;
  values(): AsyncGenerator<unknown>;
}
type FakeNode = { kind: 'file'; name: string } | FakeDir;

function fakeDir(name: string, children: FakeNode[]): FakeDir {
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const child of children) {
        if (child.kind === 'directory') yield child;
        else yield { ...child, getFile: async () => fakeFile(child.name) };
      }
    },
  };
}

async function listPaths(source: RuntimeSource): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of walkSource(source)) paths.push(entry.path);
  return paths;
}

describe('runtime source (directory handle or FileList)', () => {
  const handle = fakeDir('HOD1', [
    { kind: 'file', name: 'game.exe' },
    fakeDir('data', [
      { kind: 'file', name: 'Stage1.PAK' },
      fakeDir('sound', [{ kind: 'file', name: 'bgm.wav' }]),
    ]),
  ]) as unknown as FileSystemDirectoryHandle;

  const list = fakeFileList([
    fakeFile('game.exe', 'HOD1/game.exe'),
    fakeFile('Stage1.PAK', 'HOD1/data/Stage1.PAK'),
    fakeFile('bgm.wav', 'HOD1/data/sound/bgm.wav'),
  ]);

  it('recognises directory handles by shape, not by DOM class', () => {
    expect(isDirectoryHandle(handle)).toBe(true);
    expect(isDirectoryHandle(list)).toBe(false);
  });

  it('yields the same relative paths for both source kinds', async () => {
    const expected = ['game.exe', 'data/Stage1.PAK', 'data/sound/bgm.wav'];
    expect((await listPaths(handle)).sort()).toEqual([...expected].sort());
    expect((await listPaths(list)).sort()).toEqual([...expected].sort());
  });

  it('falls back to the bare file name when a FileList has no relative paths', async () => {
    expect(await listPaths(fakeFileList([fakeFile('a.bin'), fakeFile('b.bin')]))).toEqual(['a.bin', 'b.bin']);
  });

  it('finds files case-insensitively and reads them lazily', async () => {
    for (const source of [handle, list]) {
      const entry = await findEntry(source, 'DATA/stage1.pak');
      expect(entry?.path).toBe('data/Stage1.PAK');
      expect((await entry!.getFile()).name).toBe('Stage1.PAK');
      expect(await findEntry(source, 'missing.bin')).toBeNull();
    }
  });

  it('handles an empty FileList', async () => {
    expect(await listPaths(fakeFileList([]))).toEqual([]);
  });

  it('normalizes duck-typed FileList and directory handles in place for Hod1Runtime.load()', async () => {
    const rawList = fakeFileList([fakeFile('THOTD.EXE', 'HOD1/THOTD.EXE')]);
    expect(normalizeRuntimeSource(rawList)).toBe(rawList);
    expect(typeof rawList.item).toBe('function');
    expect(rawList.item(0)?.name).toBe('THOTD.EXE');
    expect(rawList.item(1)).toBeNull();

    const rawDir = fakeDir('HOD1', [
      { kind: 'file', name: 'THOTD.EXE' },
      fakeDir('Music', [{ kind: 'file', name: 'Track02.ogg' }]),
    ]) as unknown as FileSystemDirectoryHandle;
    expect(normalizeRuntimeSource(rawDir)).toBe(rawDir);
    const topEntries: string[] = [];
    for await (const [name, entry] of rawDir.entries()) {
      topEntries.push(`${name}:${entry.kind}`);
      if (entry.kind === 'directory') {
        for await (const [subName] of (entry as FileSystemDirectoryHandle).entries()) {
          topEntries.push(`${name}/${subName}`);
        }
      }
    }
    expect(topEntries).toEqual(['THOTD.EXE:file', 'Music:directory', 'Music/Track02.ogg']);
  });
});

describe('runtime registry and OriginalHod1RuntimeAdapter', () => {
  afterEach(() => {
    resetOriginalRuntime();
  });

  it('registers the original runtime adapter by default alongside the explicitly labeled fixture', () => {
    expect(hasOriginalRuntime()).toBe(true);
    const options = runtimeOptions();
    expect(options).toHaveLength(2);
    expect(options[0]).toMatchObject({
      id: 'original',
      label: 'Original The House of the Dead',
      needsFolder: true,
      isFixture: false,
      available: true,
    });
    expect(options[1]).toMatchObject({
      id: 'fixture',
      label: FIXTURE_LABEL,
      needsFolder: false,
      isFixture: true,
      available: true,
    });
    const created = options[0]!.create();
    expect(created).toBeInstanceOf(OriginalHod1RuntimeAdapter);
    expect(created.info).toEqual(DEFAULT_ORIGINAL_RUNTIME_INFO);
    created.dispose();
  });

  it('supports registerOriginalRuntime(null) in tests and restores via resetOriginalRuntime()', () => {
    registerOriginalRuntime(null);
    expect(hasOriginalRuntime()).toBe(false);
    const disabled = runtimeOptions()[0]!;
    expect(disabled.available).toBe(false);
    expect(disabled.unavailableReason).toContain('runtimeUnavailable');
    expect(() => disabled.create()).toThrowError(RuntimeUnavailableError);

    resetOriginalRuntime();
    expect(hasOriginalRuntime()).toBe(true);
    expect(runtimeOptions()[0]!.available).toBe(true);
  });

  it('delegates load, start, setInput, getAudioNode, getMediaStream, setOverlay, stop, dispose, stats, and onStatus to Hod1Runtime', async () => {
    const fakeCanvas = { width: 640, height: 480 } as unknown as HTMLCanvasElement;
    const fakeAudioNode = { connect: vi.fn() } as unknown as AudioNode;
    const fakeMediaStream = { id: 'stream-1' } as unknown as MediaStream;
    const fakeContext = { audioContext: {} as AudioContext } satisfies RuntimeContext;
    const files = fakeFileList([fakeFile('THOTD.EXE', 'HOD1/THOTD.EXE')]);

    let capturedOptions: Hod1RuntimeModuleOptions | undefined;
    const loadSpy = vi.fn(async (_source: RuntimeSource, _ctx: RuntimeContext): Promise<RuntimeInfo> => {
      capturedOptions?.onStatus?.('Mounting game files...');
      return DEFAULT_ORIGINAL_RUNTIME_INFO;
    });
    const startSpy = vi.fn(async () => {
      capturedOptions?.onStatus?.('Launching THOTD.EXE...');
    });
    const stopSpy = vi.fn(async () => undefined);
    const disposeSpy = vi.fn();
    const setInputSpy = vi.fn();
    const setOverlaySpy = vi.fn();
    const getMediaStreamSpy = vi.fn((_fps?: number) => fakeMediaStream);
    const statsSpy = vi.fn(() => ({ running: true, mirrorFps: 60 }));

    class MockHod1Runtime implements Hod1RuntimeInstance {
      readonly info = DEFAULT_ORIGINAL_RUNTIME_INFO;
      constructor(options?: Hod1RuntimeModuleOptions) {
        capturedOptions = options;
      }
      load = loadSpy;
      start = startSpy;
      stop = stopSpy;
      dispose = disposeSpy;
      getCanvas = () => fakeCanvas;
      getAudioNode = () => fakeAudioNode;
      getMediaStream = getMediaStreamSpy;
      setInput = setInputSpy;
      setOverlay = setOverlaySpy;
      stats = statsSpy;
    }

    const moduleLoader = vi.fn(async (url: string) => {
      expect(url).toBe(DEFAULT_RUNTIME_MODULE_URL);
      return { Hod1Runtime: MockHod1Runtime };
    });

    const statuses: string[] = [];
    const adapter = new OriginalHod1RuntimeAdapter({
      moduleLoader,
      onStatus: (text) => statuses.push(`opt:${text}`),
    });
    const unsub = adapter.onStatus((text) => statuses.push(`sub:${text}`));
    const painter: OverlayPainter = vi.fn();
    adapter.setOverlay(painter);

    expect(adapter.kind).toBe('original');
    const info = await adapter.load(files, fakeContext);
    expect(info).toEqual(DEFAULT_ORIGINAL_RUNTIME_INFO);
    expect(capturedOptions?.baseUrl).toBe(DEFAULT_BERRRY_BASE_URL);
    expect(loadSpy).toHaveBeenCalledWith(files, fakeContext);
    expect(setOverlaySpy).toHaveBeenCalledWith(painter);

    await adapter.start();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([
      'opt:Mounting game files...',
      'sub:Mounting game files...',
      'opt:Launching THOTD.EXE...',
      'sub:Launching THOTD.EXE...',
    ]);

    unsub();
    capturedOptions?.onStatus?.('Running');
    expect(statuses).toEqual([
      'opt:Mounting game files...',
      'sub:Mounting game files...',
      'opt:Launching THOTD.EXE...',
      'sub:Launching THOTD.EXE...',
      'opt:Running',
    ]);

    expect(adapter.getCanvas()).toBe(fakeCanvas);
    expect(adapter.getAudioNode()).toBe(fakeAudioNode);
    expect(adapter.getMediaStream(30)).toBe(fakeMediaStream);
    expect(getMediaStreamSpy).toHaveBeenCalledWith(30);
    expect(adapter.stats()).toEqual({ running: true, mirrorFps: 60 });

    const input: PlayerInput = { aimX: 12345, aimY: 54321, trigger: true, reload: false, start: false };
    adapter.setInput(2, input);
    expect(setInputSpy).toHaveBeenCalledWith(2, input);

    await adapter.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    adapter.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('cleans up the inner runtime if stop() or dispose() is called while load() is in flight', async () => {
    let resolveLoad!: (info: RuntimeInfo) => void;
    const stopSpy = vi.fn(async () => undefined);
    const disposeSpy = vi.fn();

    class SlowHod1Runtime implements Hod1RuntimeInstance {
      readonly info = DEFAULT_ORIGINAL_RUNTIME_INFO;
      load = () =>
        new Promise<RuntimeInfo>((resolve) => {
          resolveLoad = resolve;
        });
      start = async () => undefined;
      stop = stopSpy;
      dispose = disposeSpy;
      getCanvas = () => ({} as HTMLCanvasElement);
      getAudioNode = () => null;
      setInput = () => undefined;
    }

    const adapter1 = new OriginalHod1RuntimeAdapter({
      moduleLoader: async () => ({ Hod1Runtime: SlowHod1Runtime }),
    });
    const loadPromise1 = adapter1.load(fakeFileList([]));
    await new Promise((r) => setTimeout(r, 10));
    await adapter1.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    resolveLoad(DEFAULT_ORIGINAL_RUNTIME_INFO);
    await expect(loadPromise1).rejects.toThrow(/stopped during load/i);

    const adapter2 = new OriginalHod1RuntimeAdapter({
      moduleLoader: async () => ({ Hod1Runtime: SlowHod1Runtime }),
    });
    const loadPromise2 = adapter2.load(fakeFileList([]));
    await new Promise((r) => setTimeout(r, 10));
    adapter2.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    resolveLoad(DEFAULT_ORIGINAL_RUNTIME_INFO);
    await expect(loadPromise2).rejects.toThrow(/disposed during load/i);
  });

  it('throws an actionable RuntimeUnavailableError when the runtime bundle is not staged', async () => {
    const adapter = new OriginalHod1RuntimeAdapter({
      moduleLoader: async () => {
        throw new Error('Failed to fetch dynamically imported module: /runtime/hod1/index.js');
      },
    });
    await expect(adapter.load(fakeFileList([]))).rejects.toThrowError(RuntimeUnavailableError);
    await expect(adapter.load(fakeFileList([]))).rejects.toThrow(/build-runtime\.sh/);
  });
});

/** Records every canvas call; property assignments are accepted and ignored. */
function recordingContext(): { ctx: CanvasRenderingContext2D; calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const ctx = new Proxy(
    {},
    {
      get: (_t, prop) => (...args: unknown[]) => {
        calls.push([String(prop), ...args]);
      },
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe('host crosshair overlay hook painter', () => {
  const centers = (calls: Array<[string, ...unknown[]]>): Array<[unknown, unknown]> =>
    calls.filter((c) => c[0] === 'arc' && c[3] !== undefined && c[3] !== 0 && c[1] !== undefined).map((c) => [c[1], c[2]]);

  it('draws nothing until a slot is active, then one crosshair per active slot at its aim', () => {
    const overlay = new SlotOverlay();
    const empty = recordingContext();
    overlay.paint(empty.ctx, 640, 480);
    expect(empty.calls.filter((c) => c[0] === 'arc')).toHaveLength(0);

    overlay.setActive(1, true);
    overlay.setInput(1, { ...NEUTRAL_INPUT, aimX: 0, aimY: AIM_MAX });
    const one = recordingContext();
    overlay.paint(one.ctx, 640, 480);
    const first = centers(one.calls)[0]!;
    expect(first).toEqual([0, 480]);

    overlay.setActive(2, true);
    overlay.setInput(2, { ...NEUTRAL_INPUT, aimX: AIM_MAX, aimY: 0, trigger: true });
    const both = recordingContext();
    overlay.paint(both.ctx, 640, 480);
    const points = centers(both.calls).map((p) => JSON.stringify(p));
    expect(points).toContain(JSON.stringify([0, 480]));
    expect(points).toContain(JSON.stringify([640, 0]));
  });

  it('uses distinct per-slot colours and can be handed over as a plain painter function', () => {
    expect(SLOT_COLORS[1]).not.toBe(SLOT_COLORS[2]);
    const overlay = new SlotOverlay();
    const painter = overlay.paint; // detached, as the runtime hook will call it
    overlay.setActive(2, true);
    const { ctx, calls } = recordingContext();
    painter(ctx, 1280, 720);
    expect(calls.some((c) => c[0] === 'arc')).toBe(true);
    expect(overlay.isActive(1)).toBe(false);
    expect(overlay.isActive(2)).toBe(true);
  });
});
