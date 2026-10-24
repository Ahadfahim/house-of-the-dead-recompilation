import { describe, expect, it } from 'vitest';
import { parseAssetManifest, type AssetManifest } from '@hod1/shared';
import { collectGameFiles } from '../../../runtime/hod1/src/files';
import {
  CacheStorageAssetCache,
  DEFAULT_ASSETS_BASE_URL,
  HostedAssetsError,
  HostedGameLoader,
  MemoryAssetCache,
  assetUrl,
  downloadGameAssets,
  fetchManifest,
  type DownloadProgress,
} from '../src/hosted';
import { normalizeRuntimeSource } from '../src/runtime';
import { walkSource } from '../src/runtime/source';

const sha = async (data: Uint8Array | string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : (data as unknown as BufferSource))), (b) => b.toString(16).padStart(2, '0')).join('');
const body = (data: Uint8Array): Response => new Response(data as unknown as BodyInit);
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

interface World {
  manifest: AssetManifest;
  /** What the "server" holds. Tests mutate this to simulate corruption. */
  content: Map<string, Uint8Array>;
  requests: string[];
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
}

async function makeWorld(files: Record<string, string>, behaviour?: (path: string, attempt: number) => Response | null): Promise<World> {
  const content = new Map(Object.entries(files).map(([p, t]) => [p, bytes(t)]));
  const list = await Promise.all([...content.entries()].map(async ([path, data]) => ({ path, size: data.length, sha256: await sha(data) })));
  const manifest = parseAssetManifest({
    schema: 1,
    game: 'hod1',
    version: (await sha(JSON.stringify(list))).slice(0, 32),
    totalBytes: list.reduce((n, f) => n + f.size, 0),
    files: list,
  });
  const requests: string[] = [];
  const attempts = new Map<string, number>();
  const prefix = `${DEFAULT_ASSETS_BASE_URL}/v/${manifest.version}/`;
  const fetchImpl = async (input: string): Promise<Response> => {
    requests.push(input);
    if (input === `${DEFAULT_ASSETS_BASE_URL}/manifest`) return Response.json(manifest);
    if (!input.startsWith(prefix)) return new Response('{}', { status: 404 });
    const path = input.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
    const attempt = (attempts.get(path) ?? 0) + 1;
    attempts.set(path, attempt);
    const special = behaviour?.(path, attempt) ?? null;
    if (special !== null) return special;
    const data = content.get(path);
    return data === undefined ? new Response('{}', { status: 404 }) : body(data);
  };
  return { manifest, content, requests, fetchImpl };
}

const GAME = {
  'THOTD.EXE': 'fake exe '.repeat(40),
  'GAMEBIOS.DLL': 'fake dll',
  'THOTD.CFG': 'cfg',
  'ART/STAGE1/DATA.VMC': 'x'.repeat(5000),
  'Music/Track02.ogg': 'ogg data',
};

const fast = { retryDelayMs: 0, sleep: async () => undefined };
const fileCount = Object.keys(GAME).length;

describe('hosted game download', () => {
  it('downloads, verifies and reports monotonically increasing progress', async () => {
    const world = await makeWorld(GAME);
    const progress: DownloadProgress[] = [];
    const result = await downloadGameAssets({
      manifest: world.manifest,
      baseUrl: DEFAULT_ASSETS_BASE_URL,
      fetchImpl: world.fetchImpl,
      onProgress: (p) => progress.push(p),
      ...fast,
    });
    expect(result.files.map((f) => f.path)).toEqual(world.manifest.files.map((f) => f.path));
    for (const f of result.files) expect(new Uint8Array(await f.blob.arrayBuffer())).toEqual(world.content.get(f.path));
    expect(progress.at(-1)).toMatchObject({ filesDone: fileCount, bytesDone: world.manifest.totalBytes, bytesTotal: world.manifest.totalBytes });
    for (let i = 1; i < progress.length; i++) expect(progress[i]!.bytesDone).toBeGreaterThanOrEqual(progress[i - 1]!.bytesDone);
    expect(result.downloadedBytes).toBe(world.manifest.totalBytes);
  });

  it('requests exactly the versioned manifest paths with encoded segments', async () => {
    const world = await makeWorld({ ...GAME, 'ART/My File (1).bin': 'abc' });
    await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, ...fast });
    expect(world.requests).toContain(assetUrl(DEFAULT_ASSETS_BASE_URL, world.manifest.version, 'ART/My File (1).bin'));
    expect(world.requests.every((r) => r.startsWith(`${DEFAULT_ASSETS_BASE_URL}/v/${world.manifest.version}/`))).toBe(true);
  });

  it('uses the versioned cache on the second run and fetches nothing', async () => {
    const world = await makeWorld(GAME);
    const cache = new MemoryAssetCache();
    const first = await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, cache, ...fast });
    expect(first.cacheStored).toBe(fileCount);
    world.requests.length = 0;
    const second = await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, cache, ...fast });
    expect(world.requests).toEqual([]);
    expect(second.cachedBytes).toBe(world.manifest.totalBytes);
    expect(second.downloadedBytes).toBe(0);
  });

  it('drops cached files of an older version and ignores a cached file with the wrong size', async () => {
    const world = await makeWorld(GAME);
    const cache = new MemoryAssetCache();
    cache.entries.set('oldversion/THOTD.EXE', new Blob(['old']));
    cache.entries.set(`${world.manifest.version}/THOTD.CFG`, new Blob(['truncated-wrong-size!!']));
    await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, cache, ...fast });
    expect([...cache.entries.keys()].some((k) => k.startsWith('oldversion/'))).toBe(false);
    expect(world.requests.some((r) => r.endsWith('/THOTD.CFG'))).toBe(true);
    expect(await cache.entries.get(`${world.manifest.version}/THOTD.CFG`)!.text()).toBe('cfg');
  });

  it('rejects content whose hash differs, never caches it, and names the file', async () => {
    const world = await makeWorld(GAME, (path) => (path === 'THOTD.CFG' ? body(bytes('bad')) : null));
    const cache = new MemoryAssetCache();
    const error = (await downloadGameAssets({
      manifest: world.manifest,
      baseUrl: DEFAULT_ASSETS_BASE_URL,
      fetchImpl: world.fetchImpl,
      cache,
      ...fast,
    }).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error).toBeInstanceOf(HostedAssetsError);
    expect(error.code).toBe('integrity');
    expect(error.path).toBe('THOTD.CFG');
    expect(cache.entries.has(`${world.manifest.version}/THOTD.CFG`)).toBe(false);
    expect(world.requests.filter((r) => r.endsWith('/THOTD.CFG')).length).toBe(3);
  });

  it('retries a corrupted transfer and succeeds when the retry is clean', async () => {
    const world = await makeWorld(GAME, (path, attempt) => (path === 'THOTD.CFG' && attempt === 1 ? body(bytes('bad')) : null));
    const result = await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, ...fast });
    expect(result.files).toHaveLength(fileCount);
  });

  it('does not let a failed attempt inflate progress', async () => {
    const world = await makeWorld(GAME, (path, attempt) => (path === 'ART/STAGE1/DATA.VMC' && attempt === 1 ? body(bytes('short')) : null));
    const progress: DownloadProgress[] = [];
    await downloadGameAssets({
      manifest: world.manifest,
      baseUrl: DEFAULT_ASSETS_BASE_URL,
      fetchImpl: world.fetchImpl,
      onProgress: (p) => progress.push(p),
      concurrency: 1,
      ...fast,
    });
    for (const p of progress) expect(p.bytesDone).toBeLessThanOrEqual(world.manifest.totalBytes);
    expect(progress.at(-1)!.bytesDone).toBe(world.manifest.totalBytes);
  });

  it('refuses a response larger than the manifest size, as size-mismatch', async () => {
    const world = await makeWorld(GAME, (path) => (path === 'THOTD.CFG' ? body(bytes('cfg-and-a-lot-more')) : null));
    const error = (await downloadGameAssets({
      manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, attempts: 1, ...fast,
    }).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error.code).toBe('size-mismatch');
  });

  it('retries network failures and HTTP 5xx, then gives a network error when they persist', async () => {
    const flaky = await makeWorld(GAME, (path, attempt) => {
      if (path !== 'THOTD.CFG') return null;
      if (attempt === 1) throw new TypeError('socket hang up');
      if (attempt === 2) return new Response('busy', { status: 503 });
      return null;
    });
    await expect(downloadGameAssets({ manifest: flaky.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: flaky.fetchImpl, ...fast })).resolves.toBeDefined();

    const down = await makeWorld(GAME, () => {
      throw new TypeError('offline');
    });
    const error = (await downloadGameAssets({ manifest: down.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: down.fetchImpl, ...fast }).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error.code).toBe('network');
    expect(error.message).toContain('offline');
  });

  it('continues without caching when the browser quota is exceeded', async () => {
    const world = await makeWorld(GAME);
    const cache = new MemoryAssetCache();
    cache.quotaBytes = 100;
    const result = await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, cache, ...fast });
    expect(result.files).toHaveLength(fileCount);
    expect(result.cacheNote).toMatch(/quota/);
    expect(result.cacheStored).toBeLessThan(fileCount);
  });

  it('survives a throwing Cache Storage (blocked storage / real quota error)', async () => {
    const world = await makeWorld(GAME);
    const quotaError = Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    const storage = {
      keys: async () => [],
      delete: async () => true,
      open: async () => ({ match: async () => undefined, put: async () => { throw quotaError; }, keys: async () => [], delete: async () => true }),
    } as unknown as CacheStorage;
    const cache = new CacheStorageAssetCache(storage);
    const result = await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, cache, ...fast });
    expect(result.files).toHaveLength(fileCount);
    expect(result.cacheNote).toMatch(/quota/);
  });

  it('skips caching up front when the storage estimate says it cannot fit', async () => {
    const world = await makeWorld(GAME);
    const opened: string[] = [];
    const storage = {
      keys: async () => [],
      delete: async () => true,
      open: async (name: string) => {
        opened.push(name);
        return { match: async () => undefined, put: async () => undefined, keys: async () => [], delete: async () => true };
      },
    } as unknown as CacheStorage;
    const cache = new CacheStorageAssetCache(storage, { estimate: async () => ({ quota: 1000, usage: 990 }) });
    const result = await downloadGameAssets({ manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, cache, ...fast });
    expect(result.cacheNote).toMatch(/not enough browser storage/);
    expect(result.cacheStored).toBe(0);
  });

  it('deletes only older hod1-assets-* caches from Cache Storage', async () => {
    const world = await makeWorld(GAME);
    const deleted: string[] = [];
    const storage = {
      keys: async () => ['hod1-assets-oldversion', `hod1-assets-${world.manifest.version}`, 'someone-elses-cache'],
      delete: async (name: string) => (deleted.push(name), true),
      open: async () => ({ match: async () => undefined, put: async () => undefined, keys: async () => [], delete: async () => true }),
    } as unknown as CacheStorage;
    await new CacheStorageAssetCache(storage).prepare(world.manifest.version, 10);
    expect(deleted).toEqual(['hod1-assets-oldversion']);
  });

  it('stops when aborted', async () => {
    const world = await makeWorld(GAME);
    const controller = new AbortController();
    controller.abort();
    const error = (await downloadGameAssets({
      manifest: world.manifest, baseUrl: DEFAULT_ASSETS_BASE_URL, fetchImpl: world.fetchImpl, signal: controller.signal, ...fast,
    }).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error.code).toBe('aborted');
    expect(world.requests).toEqual([]);
  });
});

describe('manifest fetching', () => {
  it('reports an unconfigured server distinctly', async () => {
    const fetchImpl = async (): Promise<Response> =>
      Response.json({ error: 'game_assets_not_configured', message: 'no pack' }, { status: 404 });
    const error = (await fetchManifest(DEFAULT_ASSETS_BASE_URL, fetchImpl).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error.code).toBe('not-configured');
  });

  it('reports a broken server pack as unavailable with the server message', async () => {
    const fetchImpl = async (): Promise<Response> =>
      Response.json({ error: 'game_assets_invalid', message: 'game pack file is missing: THOTD.CFG' }, { status: 503 });
    const error = (await fetchManifest(DEFAULT_ASSETS_BASE_URL, fetchImpl).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error.code).toBe('unavailable');
    expect(error.message).toContain('THOTD.CFG');
  });

  it('rejects a manifest listing unsafe paths or a stray executable', async () => {
    const world = await makeWorld(GAME);
    for (const evil of ['../escape.bin', 'DxWnd/dxwnd.exe', 'tools/setup.exe']) {
      const bad = { ...world.manifest, files: [...world.manifest.files, { path: evil, size: 1, sha256: 'a'.repeat(64) }], totalBytes: world.manifest.totalBytes + 1 };
      const error = (await fetchManifest(DEFAULT_ASSETS_BASE_URL, async () => Response.json(bad)).catch((e: unknown) => e)) as HostedAssetsError;
      expect(error.code, evil).toBe('manifest-invalid');
    }
    const garbage = (await fetchManifest(DEFAULT_ASSETS_BASE_URL, async () => new Response('<html>')).catch((e: unknown) => e)) as HostedAssetsError;
    expect(garbage.code).toBe('manifest-invalid');
  });

  it('reports an unreachable server as a network error', async () => {
    const error = (await fetchManifest(DEFAULT_ASSETS_BASE_URL, async () => { throw new TypeError('fetch failed'); }).catch((e: unknown) => e)) as HostedAssetsError;
    expect(error.code).toBe('network');
  });
});

describe('HostedGameLoader', () => {
  it('produces a folder-like RuntimeSource the existing runtime file collector accepts', async () => {
    const world = await makeWorld({ ...GAME });
    const loader = new HostedGameLoader({ fetchImpl: world.fetchImpl, cache: null });
    await loader.prepare();
    const { source, stats } = await loader.load();
    expect(stats.downloadedBytes).toBe(world.manifest.totalBytes);

    const normalized = normalizeRuntimeSource(source);
    expect(normalized).toBe(source);
    const collected = await collectGameFiles(normalized as never);
    expect(collected.map((f) => f.path).sort()).toEqual(Object.keys(GAME).sort());
    expect(await collected.find((c) => c.path === 'THOTD.CFG')!.file.text()).toBe('cfg');

    const walked: string[] = [];
    for await (const entry of walkSource(source)) walked.push(entry.path);
    expect(walked.sort()).toEqual(Object.keys(GAME).sort());
  });

  it('re-reads the manifest once when the server pack changed after prepare()', async () => {
    const oldWorld = await makeWorld(GAME);
    const newWorld = await makeWorld({ ...GAME, 'THOTD.CFG': 'new cfg' });
    let current = oldWorld;
    const fetchImpl = (input: string, init?: RequestInit): Promise<Response> => current.fetchImpl(input, init);
    const loader = new HostedGameLoader({ fetchImpl, cache: null });
    await loader.prepare();
    current = newWorld; // old version URLs now 404
    const { manifest } = await loader.load();
    expect(manifest.version).toBe(newWorld.manifest.version);
  });

  it('reports not-configured when the server has no pack', async () => {
    const loader = new HostedGameLoader({
      fetchImpl: async () => Response.json({ error: 'game_assets_not_configured', message: 'none' }, { status: 404 }),
      cache: null,
    });
    await expect(loader.prepare()).rejects.toMatchObject({ code: 'not-configured' });
  });
});
