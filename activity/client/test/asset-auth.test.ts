import { describe, expect, it } from 'vitest';
import { parseAssetManifest, type AssetManifest } from '@hod1/shared';
import {
  AssetGrantError,
  DEFAULT_ASSETS_BASE_URL,
  HostedAssetsError,
  HostedGameLoader,
  MemoryAssetCache,
  createAuthorizedFetch,
  type AssetGrant,
  type AssetGrantRequest,
} from '../src/hosted';

const sha = async (data: Uint8Array): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data as unknown as BufferSource)), (b) => b.toString(16).padStart(2, '0')).join('');

const TTL = 60_000;

/** Grants are named g1, g2, ... in the order they are issued. */
function grantSource(overrides: { ttlMs?: number; fail?: (n: number) => Error | null } = {}) {
  const state = { calls: 0 };
  const request: AssetGrantRequest = async (signal) => {
    const n = ++state.calls;
    await Promise.resolve();
    if (signal.aborted) throw new Error('grant request aborted');
    const failure = overrides.fail?.(n) ?? null;
    if (failure !== null) throw failure;
    return { token: `g${n}`, ttlMs: overrides.ttlMs ?? TTL } satisfies AssetGrant;
  };
  return { request, state };
}

/** A "server" that accepts only the tokens in `valid`. */
function serverFor(valid: Set<string>) {
  const seen: { url: string; auth: string | null; headerNames: string[] }[] = [];
  const base = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const auth = headers.get('Authorization');
    seen.push({ url: input, auth, headerNames: [...headers.keys()] });
    const token = auth?.replace(/^Bearer /, '') ?? '';
    if (!valid.has(token)) return Response.json({ error: 'grant_expired', message: 'expired' }, { status: 401 });
    return new Response('ok');
  };
  return { base, seen };
}

describe('createAuthorizedFetch', () => {
  it('passes requests through untouched when there is no grant source (local dev)', async () => {
    const seen: RequestInit[] = [];
    const wrapped = createAuthorizedFetch(undefined, async (_i, init) => {
      seen.push(init ?? {});
      return new Response('ok');
    });
    await wrapped('/api/game-assets/manifest', { cache: 'no-store' });
    expect(new Headers(seen[0]?.headers).has('Authorization')).toBe(false);
  });

  it('sends the grant in the Authorization header only, never in the URL, and keeps caller options', async () => {
    const { request } = grantSource();
    const server = serverFor(new Set(['g1']));
    const wrapped = createAuthorizedFetch(request, server.base);
    const controller = new AbortController();
    const response = await wrapped('/api/game-assets/manifest', { cache: 'no-store', signal: controller.signal, headers: { Range: 'bytes=0-3' } });
    expect(response.status).toBe(200);
    expect(server.seen[0]).toMatchObject({ url: '/api/game-assets/manifest', auth: 'Bearer g1' });
    expect(server.seen[0]!.url).not.toContain('g1');
    expect(server.seen[0]!.headerNames).toContain('range');
  });

  it('reuses one grant while it is fresh and renews it before it expires (injected clock)', async () => {
    const { request, state } = grantSource();
    const server = serverFor(new Set(['g1', 'g2']));
    let now = 1_000_000;
    const wrapped = createAuthorizedFetch(request, server.base, { now: () => now });
    await wrapped('/a');
    await wrapped('/b');
    expect(state.calls).toBe(1);
    now += TTL - 31_000; // outside the 15 s renew lead (ttl/4)
    await wrapped('/c');
    expect(state.calls).toBe(1);
    now += 20_000; // inside the lead: renewed proactively, so a request never goes out on a dying grant
    await wrapped('/d');
    expect(state.calls).toBe(2);
    expect(server.seen.map((s) => s.auth)).toEqual(['Bearer g1', 'Bearer g1', 'Bearer g1', 'Bearer g2']);
  });

  it('coalesces concurrent first requests into one grant request', async () => {
    const { request, state } = grantSource();
    const wrapped = createAuthorizedFetch(request, serverFor(new Set(['g1'])).base);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => wrapped(`/f${i}`)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(state.calls).toBe(1);
  });

  it('retries a 401 exactly once with a fresh grant, and concurrent 401s share one renewal', async () => {
    const { request, state } = grantSource();
    // g1 is already dead server-side (expired mid-download); only g2 works.
    const server = serverFor(new Set(['g2']));
    const wrapped = createAuthorizedFetch(request, server.base);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => wrapped(`/f${i}`)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(state.calls).toBe(2); // g1 once, g2 once - not one renewal per refused request
    expect(server.seen.filter((s) => s.auth === 'Bearer g2')).toHaveLength(6);
  });

  it('is bounded: a server that keeps refusing yields the 401 after one renewal, with no loop', async () => {
    const { request, state } = grantSource();
    const server = serverFor(new Set());
    const wrapped = createAuthorizedFetch(request, server.base);
    expect((await wrapped('/a')).status).toBe(401);
    expect(state.calls).toBe(2);
    expect(server.seen).toHaveLength(2);
    // The next request is again one try plus one renewal, never an open-ended sequence.
    expect((await wrapped('/b')).status).toBe(401);
    expect(state.calls).toBe(3);
    expect(server.seen).toHaveLength(4);
  });

  it('maps grant refusals to clear errors', async () => {
    const refused = createAuthorizedFetch(
      grantSource({ fail: () => new AssetGrantError(403, 'not_in_instance', 'You are not in this activity') }).request,
      serverFor(new Set()).base,
    );
    await expect(refused('/a')).rejects.toMatchObject({ name: 'HostedAssetsError', code: 'unauthorized' });
    await expect(refused('/a')).rejects.toThrow(/not in this activity/);

    const notConfigured = createAuthorizedFetch(
      grantSource({ fail: () => new AssetGrantError(404, 'game_assets_not_configured', 'none') }).request,
      serverFor(new Set()).base,
    );
    await expect(notConfigured('/a')).rejects.toMatchObject({ code: 'not-configured' });

    const down = createAuthorizedFetch(grantSource({ fail: () => new TypeError('Failed to fetch') }).request, serverFor(new Set()).base);
    await expect(down('/a')).rejects.toMatchObject({ code: 'network' });
  });

  it('does not cache a failed grant: the next request asks again', async () => {
    const { request, state } = grantSource({ fail: (n) => (n === 1 ? new TypeError('offline') : null) });
    const wrapped = createAuthorizedFetch(request, serverFor(new Set(['g2'])).base);
    await expect(wrapped('/a')).rejects.toMatchObject({ code: 'network' });
    expect((await wrapped('/a')).status).toBe(200);
    expect(state.calls).toBe(2);
  });

  describe('abort handling', () => {
    /** Grant requests that stay pending until released; they reject when their signal aborts. */
    function pendingGrant() {
      const state = { calls: 0, signals: [] as AbortSignal[], release: [] as (() => void)[] };
      const request: AssetGrantRequest = (signal) => {
        state.calls++;
        const token = `g${state.calls}`;
        state.signals.push(signal);
        return new Promise<AssetGrant>((resolve, reject) => {
          state.release.push(() => resolve({ token, ttlMs: TTL }));
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      };
      return { request, state };
    }
    const tick = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    it('rejects an already-aborted caller and cancels the grant request nobody waits for', async () => {
      const { request, state } = pendingGrant();
      const server = serverFor(new Set(['g1']));
      const wrapped = createAuthorizedFetch(request, server.base);
      const controller = new AbortController();
      controller.abort();
      await expect(wrapped('/a', { signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
      expect(state.signals[0]!.aborted).toBe(true);
      expect(server.seen).toHaveLength(0);
    });

    it('one caller aborting does not cancel the shared grant request for the others', async () => {
      const { request, state } = pendingGrant();
      const server = serverFor(new Set(['g1']));
      const wrapped = createAuthorizedFetch(request, server.base);
      const a = new AbortController();
      const first = wrapped('/a', { signal: a.signal });
      const second = wrapped('/b');
      await tick();
      a.abort();
      await expect(first).rejects.toMatchObject({ code: 'aborted' });
      expect(state.signals[0]!.aborted).toBe(false);
      state.release[0]!();
      expect((await second).status).toBe(200);
      expect(state.calls).toBe(1);
      expect(server.seen.map((s) => s.url)).toEqual(['/b']); // the aborted caller never sent a request
    });

    it('cancels the grant request once every waiting caller has aborted, then starts a fresh one', async () => {
      const { request, state } = pendingGrant();
      const wrapped = createAuthorizedFetch(request, serverFor(new Set(['g2'])).base);
      const a = new AbortController();
      const b = new AbortController();
      const pa = wrapped('/a', { signal: a.signal });
      const pb = wrapped('/b', { signal: b.signal });
      await tick();
      a.abort();
      b.abort();
      await expect(pa).rejects.toMatchObject({ code: 'aborted' });
      await expect(pb).rejects.toMatchObject({ code: 'aborted' });
      expect(state.signals[0]!.aborted).toBe(true);
      const later = wrapped('/c');
      await tick();
      expect(state.calls).toBe(2);
      state.release[1]!();
      expect((await later).status).toBe(200);
    });

    /** Grant requests that ignore their signal: each settles only when the test says so, like a provider that lags behind its abort. */
    function laggingGrant() {
      const state = {
        calls: 0,
        signals: [] as AbortSignal[],
        resolve: [] as (() => void)[],
        reject: [] as (() => void)[],
      };
      const request: AssetGrantRequest = (signal) => {
        state.calls++;
        const token = `g${state.calls}`;
        state.signals.push(signal);
        return new Promise<AssetGrant>((res, rej) => {
          state.resolve.push(() => res({ token, ttlMs: TTL }));
          state.reject.push(() => rej(new Error('aborted')));
        });
      };
      return { request, state };
    }

    it('a new request right after the last waiter aborts starts its own grant request, even before the cancelled one settles', async () => {
      const { request, state } = laggingGrant();
      const server = serverFor(new Set(['g2']));
      const wrapped = createAuthorizedFetch(request, server.base);
      const a = new AbortController();
      const first = wrapped('/a', { signal: a.signal });
      await tick();
      a.abort();
      const retry = wrapped('/b'); // same turn: the cancelled grant request has not rejected yet
      await tick();
      expect(state.signals[0]!.aborted).toBe(true);
      expect(state.signals[1]!.aborted).toBe(false);
      expect(state.calls).toBe(2);
      state.resolve[1]!();
      expect((await retry).status).toBe(200);
      state.reject[0]!(); // the cancelled request finally settles
      await expect(first).rejects.toMatchObject({ code: 'aborted' });
      expect(server.seen).toEqual([expect.objectContaining({ url: '/b', auth: 'Bearer g2' })]);
      expect(state.calls).toBe(2);
    });

    it('a cancelled grant request that still succeeds late does not replace the grant a newer request stored', async () => {
      const { request, state } = laggingGrant();
      const server = serverFor(new Set(['g2']));
      const wrapped = createAuthorizedFetch(request, server.base);
      const a = new AbortController();
      const first = wrapped('/a', { signal: a.signal });
      await tick();
      a.abort();
      await expect(first).rejects.toMatchObject({ code: 'aborted' });
      const second = wrapped('/b');
      await tick();
      state.resolve[1]!();
      expect((await second).status).toBe(200);
      state.resolve[0]!(); // g1 arrives after the abort, after g2 is already held
      await tick();
      expect((await wrapped('/c')).status).toBe(200);
      expect(server.seen.map((s) => s.auth)).toEqual(['Bearer g2', 'Bearer g2']);
      expect(state.calls).toBe(2); // g1 was neither used nor "renewed" around
    });

    it('a cancelled grant request that succeeds late is discarded, not stored for the next caller', async () => {
      const { request, state } = laggingGrant();
      const server = serverFor(new Set(['g2']));
      const wrapped = createAuthorizedFetch(request, server.base);
      const a = new AbortController();
      const first = wrapped('/a', { signal: a.signal });
      await tick();
      a.abort();
      await expect(first).rejects.toMatchObject({ code: 'aborted' });
      state.resolve[0]!();
      await tick();
      const next = wrapped('/b');
      await tick();
      expect(state.calls).toBe(2);
      state.resolve[1]!();
      expect((await next).status).toBe(200);
      expect(server.seen.map((s) => s.auth)).toEqual(['Bearer g2']);
    });

    it('an abort while the file request is in flight is the base fetch abort, with no renewal or retry', async () => {
      const { request, state } = grantSource();
      let sent = 0;
      const wrapped = createAuthorizedFetch(request, (_i, init) => {
        sent++;
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
        });
      });
      const controller = new AbortController();
      const pending = wrapped('/a', { signal: controller.signal });
      await new Promise((r) => setTimeout(r, 0));
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(state.calls).toBe(1);
      expect(sent).toBe(1);
    });
  });
});

describe('HostedGameLoader with game-data authorization', () => {
  async function world(files: Record<string, string>, valid: Set<string>) {
    const enc = new TextEncoder();
    const content = new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)]));
    const list = await Promise.all([...content].map(async ([path, data]) => ({ path, size: data.length, sha256: await sha(data) })));
    const manifest: AssetManifest = parseAssetManifest({
      schema: 1,
      game: 'hod1',
      version: (await sha(enc.encode(JSON.stringify(list)))).slice(0, 32),
      totalBytes: list.reduce((n, f) => n + f.size, 0),
      files: list,
    });
    const prefix = `${DEFAULT_ASSETS_BASE_URL}/v/${manifest.version}/`;
    const requests: { url: string; auth: string | null }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      const auth = new Headers(init?.headers).get('Authorization');
      requests.push({ url: input, auth });
      if (!valid.has(auth?.replace(/^Bearer /, '') ?? '')) {
        return Response.json({ error: auth === null ? 'grant_missing' : 'grant_expired', message: 'no' }, { status: 401 });
      }
      if (input === `${DEFAULT_ASSETS_BASE_URL}/manifest`) return Response.json(manifest);
      const data = content.get(input.slice(prefix.length).split('/').map(decodeURIComponent).join('/'));
      return data === undefined ? new Response('{}', { status: 404 }) : new Response(data as unknown as BodyInit);
    };
    return { manifest, requests, fetchImpl };
  }

  const GAME = { 'THOTD.EXE': 'exe '.repeat(20), 'GAMEBIOS.DLL': 'dll', 'ART/DATA.VMC': 'v'.repeat(500) };
  const fileCount = Object.keys(GAME).length;

  it('obtains a grant before the manifest, then authorizes every file, with the grant only in headers', async () => {
    const w = await world(GAME, new Set(['g1']));
    const { request, state } = grantSource();
    const loader = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache: null, assetGrant: request });
    await loader.prepare();
    expect(w.requests[0]).toEqual({ url: `${DEFAULT_ASSETS_BASE_URL}/manifest`, auth: 'Bearer g1' });
    await loader.load();
    expect(state.calls).toBe(1);
    expect(w.requests).toHaveLength(1 + fileCount);
    expect(w.requests.every((r) => r.auth === 'Bearer g1' && !r.url.includes('g1'))).toBe(true);
  });

  it('renews a grant the server no longer accepts and still finishes with verified data', async () => {
    const w = await world(GAME, new Set(['g2']));
    const { request, state } = grantSource();
    const loader = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache: null, assetGrant: request });
    await loader.prepare(); // g1 is refused -> transparently renewed to g2
    const { stats } = await loader.load();
    expect(stats.downloadedBytes).toBe(w.manifest.totalBytes);
    expect(state.calls).toBe(2);
  });

  it('fails with a clear, non-retryable error when the server keeps refusing the grant', async () => {
    const w = await world(GAME, new Set());
    const { request, state } = grantSource();
    const loader = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache: null, assetGrant: request });
    const failure = await loader.prepare().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(HostedAssetsError);
    expect(failure).toMatchObject({ code: 'unauthorized' });
    expect((failure as HostedAssetsError).retryable).toBe(false);
    expect((failure as Error).message).toMatch(/expired/);
    expect((failure as Error).message).not.toMatch(/\bg[12]\b/);
    expect(state.calls).toBe(2);
  });

  it('names a wrong-version grant clearly and never retries file downloads in a loop', async () => {
    const data = new TextEncoder().encode('abc');
    const manifest = parseAssetManifest({
      schema: 1,
      game: 'hod1',
      version: 'a'.repeat(32),
      totalBytes: 6,
      files: [
        { path: 'THOTD.EXE', size: 3, sha256: await sha(data) },
        { path: 'GAMEBIOS.DLL', size: 3, sha256: await sha(data) },
      ],
    });
    let fileRequests = 0;
    const { request, state } = grantSource();
    const loader = new HostedGameLoader({
      cache: null,
      assetGrant: request,
      fetchImpl: async (input) => {
        if (input.endsWith('/manifest')) return Response.json(manifest);
        fileRequests++;
        return Response.json({ error: 'grant_wrong_pack', message: 'x' }, { status: 401 });
      },
    });
    await loader.prepare();
    const failure = await loader.load().catch((e: unknown) => e);
    expect(failure).toMatchObject({ code: 'unauthorized' });
    expect((failure as Error).message).toMatch(/different game data version/);
    expect(fileRequests).toBeLessThanOrEqual(8); // at most one request + one renewal retry per in-flight file
    expect(state.calls).toBeLessThanOrEqual(4);
  });

  it('a warm cache needs only the authorized manifest, fetches zero file bytes and still SHA-verifies', async () => {
    const w = await world(GAME, new Set(['g1']));
    const cache = new MemoryAssetCache();
    const first = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache, assetGrant: grantSource().request });
    await first.prepare();
    await first.load();

    // Corrupt one cached entry: it must be evicted and re-downloaded (authorized), never trusted.
    await cache.put(w.manifest.version, w.manifest.files.find((f) => f.path === 'GAMEBIOS.DLL')!, new Blob(['xxx']));
    w.requests.length = 0;
    const second = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache, assetGrant: grantSource().request });
    await second.prepare();
    const { stats } = await second.load();
    expect(stats.cacheEvicted).toBe(1);
    const fileRequests = w.requests.filter((r) => !r.url.endsWith('/manifest'));
    expect(fileRequests.map((r) => r.url)).toEqual([`${DEFAULT_ASSETS_BASE_URL}/v/${w.manifest.version}/GAMEBIOS.DLL`]);
    expect(w.requests.every((r) => r.auth === 'Bearer g1')).toBe(true);

    // Fully warm: the only request is the authorized manifest.
    w.requests.length = 0;
    const third = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache, assetGrant: grantSource().request });
    await third.prepare();
    const warm = await third.load();
    expect(warm.stats.cachedBytes).toBe(w.manifest.totalBytes);
    expect(w.requests.map((r) => r.url)).toEqual([`${DEFAULT_ASSETS_BASE_URL}/manifest`]);
  });

  it('an abort during the download keeps its meaning through the authorization layer', async () => {
    const w = await world(GAME, new Set(['g1']));
    const controller = new AbortController();
    const loader = new HostedGameLoader({
      cache: null,
      assetGrant: grantSource().request,
      fetchImpl: async (input, init) => {
        if (!input.endsWith('/manifest')) controller.abort();
        if (init?.signal?.aborted === true) throw new DOMException('aborted', 'AbortError');
        return w.fetchImpl(input, init);
      },
    });
    await loader.prepare();
    await expect(loader.load(undefined, controller.signal)).rejects.toMatchObject({ code: 'aborted' });
  });

  it('without a grant source (local dev) requests carry no Authorization header', async () => {
    const w = await world(GAME, new Set(['']));
    const loader = new HostedGameLoader({ fetchImpl: w.fetchImpl, cache: null });
    await loader.prepare();
    await loader.load();
    expect(w.requests.every((r) => r.auth === null)).toBe(true);
  });
});
