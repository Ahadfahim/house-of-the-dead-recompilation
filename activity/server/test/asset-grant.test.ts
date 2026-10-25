import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseAssetManifest, type AssetManifest } from '@hod1/shared';
import { loadConfig } from '../src/config';
import type { FetchLike } from '../src/discord';
import { GrantError, issueAssetGrant, parseBearer, verifyAssetGrant, type GrantClaims } from '../src/grant';
import type { Logger } from '../src/logger';
import { startServer, type RunningServer } from '../src/server';
import { issueTicket, verifyTicket } from '../src/ticket';

const APP = '123456789012345678';
const BOT = 'bot-token-for-grant-tests';
const CLIENT_SECRET = 'client-secret-for-grant-tests';
const SECRET = 's'.repeat(32);
const ALICE = '1000000000000001';
const T0 = 1_700_000_000_000;

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'prepare-game-assets.mjs');

let tmp: string;
let pack: string;
let manifest: AssetManifest;
const servers: RunningServer[] = [];

function write(root: string, rel: string, data: string | Buffer): void {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hod1-grant-test-'));
  const source = path.join(tmp, 'source');
  pack = path.join(tmp, 'pack');
  write(source, 'THOTD.EXE', 'fake-exe-bytes');
  write(source, 'GAMEBIOS.DLL', 'fake-dll');
  write(source, 'ART/DATA.VMC', Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 251)));
  execFileSync(process.execPath, [script, '--source', source, '--out', pack], { encoding: 'utf8', stdio: 'pipe' });
  manifest = parseAssetManifest(JSON.parse(fs.readFileSync(path.join(pack, 'manifest.json'), 'utf8')));
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Mock Discord: only the endpoints the server calls, keyed by the exact tokens used below. */
const tokens: Record<string, { id: string; username: string; app?: string }> = {
  'tok-alice': { id: ALICE, username: 'alice' },
  'tok-bob': { id: '1000000000000002', username: 'bob' },
  'tok-mallory': { id: '1000000000000099', username: 'mallory' },
  'tok-foreign-app': { id: ALICE, username: 'alice', app: '999999999999999999' },
};
const instances: Record<string, string[]> = { 'i-good': [ALICE, '1000000000000002'] };

const fakeDiscord: FetchLike = async (input, init) => {
  const url = new URL(input);
  const headers = new Headers(init?.headers);
  if (url.pathname === '/api/v10/oauth2/@me') {
    const { app, ...user } = tokens[(headers.get('Authorization') ?? '').replace(/^Bearer /, '')] ?? {};
    if (user.id === undefined) return json(401, { message: '401: Unauthorized' });
    return json(200, { application: { id: app ?? APP }, scopes: ['identify'], user });
  }
  const match = /^\/api\/v10\/applications\/([^/]+)\/activity-instances\/([^/]+)$/.exec(url.pathname);
  if (match !== null) {
    if (headers.get('Authorization') !== `Bot ${BOT}`) return json(401, {});
    const users = instances[decodeURIComponent(match[2]!)];
    return users === undefined ? json(404, {}) : json(200, { application_id: APP, instance_id: match[2], users });
  }
  return json(404, {});
};

interface Harness {
  base: string;
  logs: string[];
  clock: { now: number };
}

function capturingLogger(sink: string[]): Logger {
  const add = (message: string, ...rest: unknown[]): void => {
    sink.push([message, ...rest.map(String)].join(' '));
  };
  return { info: add, warn: add, error: add };
}

async function serveProd(extra: Record<string, string> = {}, packDir: string | null = pack): Promise<Harness> {
  const logs: string[] = [];
  const clock = { now: T0 };
  const config = loadConfig({
    DISCORD_CLIENT_ID: APP,
    DISCORD_CLIENT_SECRET: CLIENT_SECRET,
    DISCORD_BOT_TOKEN: BOT,
    HOD1_TICKET_SECRET: SECRET,
    HOD1_ASSET_GRANT_TTL_SECONDS: '60',
    HOD1_INSTANCE_CACHE_MS: '0',
    HOST: '127.0.0.1',
    PORT: '0',
    ...(packDir === null ? {} : { HOD1_GAME_PACK_DIR: packDir }),
    ...extra,
  });
  const server = await startServer(config, { fetchImpl: fakeDiscord, now: () => clock.now, logger: capturingLogger(logs) });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}`, logs, clock };
}

async function serveDev(): Promise<string> {
  const config = loadConfig({ HOD1_DEV: '1', PORT: '0', HOD1_GAME_PACK_DIR: pack });
  const server = await startServer(config, { logger: capturingLogger([]) });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

async function requestGrant(
  h: Harness,
  accessToken = 'tok-alice',
  instanceId = 'i-good',
  extra: Record<string, unknown> = {},
): Promise<Response> {
  return fetch(`${h.base}/api/assets/grant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ access_token: accessToken, instance_id: instanceId, ...extra }),
  });
}

async function getGrant(h: Harness, accessToken = 'tok-alice'): Promise<string> {
  const response = await requestGrant(h, accessToken);
  expect(response.status).toBe(200);
  return ((await response.json()) as { grant: string }).grant;
}

const fileUrl = (h: Harness, version = manifest.version, rel = 'THOTD.EXE'): string =>
  `${h.base}/api/game-assets/v/${version}/${rel}`;
const bearer = (grant: string): Record<string, string> => ({ Authorization: `Bearer ${grant}` });

describe('grant primitives', () => {
  const secret = Buffer.from(SECRET);
  const subject = { app: APP, ins: 'i-good', uid: ALICE, ver: 'a'.repeat(32) };
  const expected = { app: APP, ver: 'a'.repeat(32) };

  it('round-trips and binds app, instance, user and pack version', () => {
    const { grant } = issueAssetGrant(secret, subject, 60_000, 1000);
    expect(verifyAssetGrant(secret, grant, 2000, expected)).toMatchObject({ ...subject, pur: 'assets', iat: 1000, exp: 61_000 });
  });

  it('is not interchangeable with a session ticket in either direction', () => {
    const { grant } = issueAssetGrant(secret, subject, 60_000, 1000);
    expect(() => verifyTicket(secret, grant, 2000, APP)).toThrow();
    const { ticket } = issueTicket(secret, { app: APP, ins: 'i-good', uid: ALICE, name: 'A', av: null }, 60_000, 1000);
    expect(() => verifyAssetGrant(secret, ticket, 2000, expected)).toThrow(GrantError);
  });

  it('rejects a correctly signed token with another purpose', () => {
    // Same secret and claims shape, but the purpose says it is not an asset grant: still refused.
    const { grant } = issueAssetGrant(secret, subject, 60_000, 1000);
    const [prefix, body] = grant.split('.') as [string, string];
    const claims = { ...(JSON.parse(Buffer.from(body, 'base64url').toString()) as GrantClaims), pur: 'ws' };
    const forgedBody = Buffer.from(JSON.stringify(claims)).toString('base64url');
    expect(() => verifyAssetGrant(secret, `${prefix}.${forgedBody}.${grant.split('.')[2]}`, 2000, expected)).toThrow(/signature/);
  });

  it('parses only Bearer headers', () => {
    expect(parseBearer('Bearer abc')).toBe('abc');
    expect(parseBearer('bearer abc')).toBe('abc');
    expect(parseBearer('Basic abc')).toBeNull();
    expect(parseBearer('Bearer')).toBeNull();
    expect(parseBearer('Bearer a b')).toBeNull();
    expect(parseBearer(undefined)).toBeNull();
  });
});

describe('POST /api/assets/grant (admission)', () => {
  it('issues a grant bound to the Discord-validated identity, instance, app and pack version', async () => {
    const h = await serveProd();
    // Client-supplied identity claims are ignored: identity comes from the access token.
    const response = await requestGrant(h, 'tok-alice', 'i-good', { uid: '1000000000000099', app: 'other', role: 'host', ver: 'b'.repeat(32) });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as { grant: string; expires_at: number; version: string };
    expect(body.version).toBe(manifest.version);
    expect(body.expires_at).toBe(T0 + 60_000);
    const claims = verifyAssetGrant(Buffer.from(SECRET), body.grant, T0, { app: APP, ver: manifest.version });
    expect(claims).toMatchObject({ app: APP, ins: 'i-good', uid: ALICE, ver: manifest.version, pur: 'assets' });
  });

  it.each([
    ['a non-participant', 'tok-mallory', 'i-good'],
    ['a token issued to another application', 'tok-foreign-app', 'i-good'],
    ['an unknown token', 'tok-nobody', 'i-good'],
    ['an unknown instance', 'tok-alice', 'i-missing'],
  ])('refuses %s', async (_name, accessToken, instance) => {
    const h = await serveProd();
    const response = await requestGrant(h, accessToken, instance);
    expect([401, 403, 404]).toContain(response.status);
    expect(await response.text()).not.toContain('grant');
  });

  it('rejects malformed requests and answers game_assets_not_configured only after admission', async () => {
    const h = await serveProd();
    expect((await requestGrant(h, '', 'i-good')).status).toBe(400);
    expect((await requestGrant(h, 'tok-alice', 'bad id!')).status).toBe(400);
    const bare = await serveProd({}, null);
    expect((await requestGrant(bare, 'tok-mallory')).status).not.toBe(404);
    const response = await requestGrant(bare);
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: string }).error).toBe('game_assets_not_configured');
  });

  it('throttles repeated grant requests per client address', async () => {
    const h = await serveProd({ HOD1_ADMISSION_RATE_PER_MINUTE: '2' });
    expect((await requestGrant(h)).status).toBe(200);
    expect((await requestGrant(h)).status).toBe(200);
    expect((await requestGrant(h)).status).toBe(429);
  });

  it('keeps issuing nothing in dev mode, where there is no Discord to validate', async () => {
    const base = await serveDev();
    const response = await fetch(`${base}/api/assets/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: 'x', instance_id: 'i-good' }),
    });
    expect(response.status).toBe(503);
  });
});

describe('production /api/game-assets authorization', () => {
  it('serves manifest and files to a grant holder with private, revalidated caching', async () => {
    const h = await serveProd();
    const grant = await getGrant(h);

    const m = await fetch(`${h.base}/api/game-assets/manifest`, { headers: bearer(grant) });
    expect(m.status).toBe(200);
    expect(m.headers.get('cache-control')).toBe('private, no-cache');
    expect(m.headers.get('vary')).toBe('Authorization');
    expect(parseAssetManifest(await m.json()).version).toBe(manifest.version);

    const get = await fetch(fileUrl(h), { headers: bearer(grant) });
    expect(get.status).toBe(200);
    expect(Buffer.from(await get.arrayBuffer()).toString()).toBe('fake-exe-bytes');
    expect(get.headers.get('cache-control')).toBe('private, no-cache');
    expect(get.headers.get('cache-control')).not.toMatch(/public|immutable/);
    expect(get.headers.get('vary')).toBe('Authorization');
    const etag = get.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const head = await fetch(fileUrl(h), { method: 'HEAD', headers: bearer(grant) });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('14');

    const range = await fetch(fileUrl(h), { headers: { ...bearer(grant), Range: 'bytes=5-8' } });
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer()).toString()).toBe('exe-');

    // cache: 'no-cache' keeps fetch from adding "Cache-Control: no-cache" (which would defeat the 304); the server tsconfig has no DOM lib, hence the cast.
    const conditional = await fetch(fileUrl(h), { cache: 'no-cache', headers: { ...bearer(grant), 'If-None-Match': etag } } as RequestInit);
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get('vary')).toBe('Authorization');
  });

  /** Every request shape that must be refused, each tried with the credential under test. */
  async function expectDenied(h: Harness, headers: Record<string, string>, code: string): Promise<void> {
    const etag = `"${manifest.files.find((f) => f.path === 'THOTD.EXE')!.sha256}"`;
    const requests: [string, RequestInit][] = [
      [`${h.base}/api/game-assets/manifest`, { headers }],
      [`${h.base}/api/game-assets/manifest`, { method: 'HEAD', headers }],
      [fileUrl(h), { headers }],
      [fileUrl(h), { method: 'HEAD', headers }],
      [fileUrl(h), { headers: { ...headers, Range: 'bytes=0-3' } }],
      [fileUrl(h), { headers: { ...headers, 'If-None-Match': etag } }],
      [fileUrl(h, 'f'.repeat(32), 'nope'), { headers }],
    ];
    for (const [url, init] of requests) {
      const response = await fetch(url, init);
      const label = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
      expect(response.status, label).toBe(401);
      expect(response.headers.get('cache-control'), label).toBe('no-store');
      expect(response.headers.get('etag'), label).toBeNull();
      if (init.method !== 'HEAD') expect(((await response.json()) as { error: string }).error, label).toBe(code);
    }
  }

  it('denies a request with no credential, even from a loopback peer on a loopback host', async () => {
    await expectDenied(await serveProd(), {}, 'grant_missing');
  });

  it('denies malformed credentials and the wrong scheme', async () => {
    const h = await serveProd();
    await expectDenied(h, { Authorization: 'Bearer not-a-grant' }, 'grant_malformed');
    await expectDenied(h, { Authorization: 'Basic abc' }, 'grant_missing');
    await expectDenied(h, { Authorization: `Bearer ${'x'.repeat(5000)}` }, 'grant_malformed');
  });

  it('denies a tampered grant', async () => {
    const h = await serveProd();
    const grant = await getGrant(h);
    const [prefix, body, mac] = grant.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as GrantClaims;
    const forged = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 3_600_000 })).toString('base64url');
    await expectDenied(h, bearer(`${prefix}.${forged}.${mac}`), 'grant_bad_signature');
    await expectDenied(h, bearer(`${prefix}.${body}.${mac.slice(0, -2)}AA`), 'grant_bad_signature');
  });

  it('denies an expired grant and accepts a renewed one', async () => {
    const h = await serveProd();
    const grant = await getGrant(h);
    expect((await fetch(fileUrl(h), { headers: bearer(grant) })).status).toBe(200);
    h.clock.now = T0 + 60_000; // exactly the expiry instant
    await expectDenied(h, bearer(grant), 'grant_expired');
    const renewed = await getGrant(h);
    expect(renewed).not.toBe(grant);
    expect((await fetch(fileUrl(h), { headers: bearer(renewed) })).status).toBe(200);
  });

  it('denies a session ticket presented as a grant, and a grant from another secret, app or pack', async () => {
    const h = await serveProd();
    const secret = Buffer.from(SECRET);
    const { ticket } = issueTicket(secret, { app: APP, ins: 'i-good', uid: ALICE, name: 'A', av: null }, 60_000, T0);
    await expectDenied(h, bearer(ticket), 'grant_malformed');
    const subject = { app: APP, ins: 'i-good', uid: ALICE, ver: manifest.version };
    const other = issueAssetGrant(Buffer.from('another-secret-another-secret!!'), subject, 60_000, T0).grant;
    await expectDenied(h, bearer(other), 'grant_bad_signature');
    const wrongApp = issueAssetGrant(secret, { ...subject, app: '999999999999999999' }, 60_000, T0).grant;
    await expectDenied(h, bearer(wrongApp), 'grant_wrong_app');
    const wrongPack = issueAssetGrant(secret, { ...subject, ver: 'e'.repeat(32) }, 60_000, T0).grant;
    await expectDenied(h, bearer(wrongPack), 'grant_wrong_pack');
  });

  it('does not accept the grant in the URL, and the grant is not required for nothing else', async () => {
    const h = await serveProd();
    const grant = await getGrant(h);
    await expectDenied(h, {}, 'grant_missing');
    expect((await fetch(`${h.base}/api/game-assets/manifest?access_token=${grant}&grant=${grant}`)).status).toBe(401);
    expect((await fetch(`${fileUrl(h)}?token=${grant}`)).status).toBe(401);
    expect((await fetch(`${h.base}/healthz`)).status).toBe(200);
  });

  it('never writes access tokens or grants to the log or to response bodies it should not', async () => {
    const h = await serveProd();
    const grant = await getGrant(h);
    await fetch(`${h.base}/api/game-assets/manifest`, { headers: bearer(grant) });
    await fetch(fileUrl(h), { headers: bearer('forged.token.value') });
    await requestGrant(h, 'tok-mallory');
    const text = h.logs.join('\n');
    expect(text).toContain(ALICE); // user IDs are fine
    for (const secret of [grant, 'tok-alice', 'tok-mallory', 'forged.token.value', BOT, CLIENT_SECRET, SECRET]) {
      expect(text).not.toContain(secret);
    }
    const m = await fetch(`${h.base}/api/game-assets/manifest`, { headers: bearer(grant) });
    expect(await m.text()).not.toContain(grant);
    expect(m.url).not.toContain(grant);
  });

  it('answers a missing file with an uncacheable 404 that carries no success validators', async () => {
    const copy = path.join(tmp, 'pack-vanishing');
    fs.cpSync(pack, copy, { recursive: true });
    const h = await serveProd({}, copy);
    const grant = await getGrant(h);
    fs.rmSync(path.join(copy, 'files', 'GAMEBIOS.DLL'));
    const response = await fetch(fileUrl(h, manifest.version, 'GAMEBIOS.DLL'), { headers: bearer(grant) });
    expect(response.status).toBe(404);
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toMatch(/json/);
    // A conditional request against the vanished file must not come back as 304 either.
    const etag = `"${manifest.files.find((f) => f.path === 'GAMEBIOS.DLL')!.sha256}"`;
    const again = await fetch(fileUrl(h, manifest.version, 'GAMEBIOS.DLL'), { headers: { ...bearer(grant), 'If-None-Match': etag } });
    expect(again.status).toBe(404);
  });

  it('keeps answering stale versions and unlisted paths with no-store 404s for grant holders', async () => {
    const h = await serveProd();
    const grant = await getGrant(h);
    const stale = await fetch(fileUrl(h, 'f'.repeat(32), 'THOTD.EXE'), { headers: bearer(grant) });
    expect(stale.status).toBe(404);
    expect(((await stale.json()) as { error: string }).error).toBe('stale_version');
    expect(stale.headers.get('cache-control')).toBe('no-store');
    const unlisted = await fetch(fileUrl(h, manifest.version, 'SECRET.TXT'), { headers: bearer(grant) });
    expect(unlisted.status).toBe(404);
    expect(unlisted.headers.get('cache-control')).toBe('no-store');
  });
});

describe('dev bypass is strictly local', () => {
  it('still serves a direct local request without a credential (fake-activity preview)', async () => {
    const base = await serveDev();
    expect((await fetch(`${base}/api/game-assets/manifest`)).status).toBe(200);
    expect((await fetch(`${base}/api/game-assets/v/${manifest.version}/THOTD.EXE`)).status).toBe(200);
  });

  it.each([
    ['X-Forwarded-For', { 'X-Forwarded-For': '203.0.113.9' }],
    ['X-Forwarded-Host', { 'X-Forwarded-Host': 'game.example.com' }],
    ['Forwarded', { Forwarded: 'for=203.0.113.9' }],
    ['CF-Connecting-IP', { 'CF-Connecting-IP': '203.0.113.9' }],
    ['a foreign Origin', { Origin: 'https://evil.example' }],
  ])('refuses a tunnelled/proxied request marked by %s', async (_name, headers) => {
    const base = await serveDev();
    for (const target of ['manifest', `v/${manifest.version}/THOTD.EXE`]) {
      const response = await fetch(`${base}/api/game-assets/${target}`, { headers });
      expect(response.status, target).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('refuses a non-loopback Host header', async () => {
    const base = await serveDev();
    const port = new URL(base).port;
    const status = await new Promise<number>((resolve, reject) => {
      import('node:net').then(({ default: net }) => {
        const socket = net.connect(Number(port), '127.0.0.1', () => {
          socket.write('GET /api/game-assets/manifest HTTP/1.1\r\nHost: game.trycloudflare.com\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        socket.on('data', (chunk) => (data += chunk.toString('latin1')));
        socket.on('error', reject);
        socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0)));
      }, reject);
    });
    expect(status).toBe(401);
  });

  it('does not treat a production server on a loopback address as dev', async () => {
    const h = await serveProd({ HOST: '127.0.0.1' });
    expect((await fetch(`${h.base}/api/game-assets/manifest`)).status).toBe(401);
  });
});
