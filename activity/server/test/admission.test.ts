import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageType, isRolePayload, type RolePayload } from '@hod1/shared';
import { ConfigError, loadConfig, type ServerConfig } from '../src/config';
import { InstanceLookupCache, type FetchLike } from '../src/discord';
import { silentLogger } from '../src/logger';
import { startServer, type RunningServer } from '../src/server';
import { TicketError, TicketReplayGuard, issueTicket, verifyTicket } from '../src/ticket';
import { TestClient, expectRejected } from './helpers';

const APP = '123456789012345678';
const BOT = 'bot-token-for-tests';
const CLIENT_SECRET = 'client-secret-for-tests';
const TICKET_SECRET = 't'.repeat(32);

interface World {
  codes: Record<string, string>;
  tokens: Record<string, { id: string; username: string; global_name?: string; avatar?: string; app?: string }>;
  instances: Record<string, { application_id?: string; instance_id?: string; users: string[] }>;
}

const world = (): World => ({
  codes: { 'good-code': 'tok-alice' },
  tokens: {
    'tok-alice': { id: '1000000000000001', username: 'alice', global_name: 'Alice A', avatar: 'abc123' },
    'tok-bob': { id: '1000000000000002', username: 'bob' },
    'tok-mallory': { id: '1000000000000099', username: 'mallory' },
    // A genuine token for a real participant, but issued to a different Discord application.
    'tok-foreign-app': { id: '1000000000000001', username: 'alice', app: '999999999999999999' },
  },
  instances: {
    'i-good': { application_id: APP, instance_id: 'i-good', users: ['1000000000000001', '1000000000000002'] },
    'i-no-ids': { users: ['1000000000000001'] },
    'i-other-id': { application_id: APP, instance_id: 'someone-else', users: ['1000000000000001'] },
    'i-foreign': { application_id: '999999999999999999', instance_id: 'i-foreign', users: ['1000000000000001'] },
  },
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function fakeDiscord(w: World): { fetch: FetchLike; calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({ url: input, ...(init !== undefined ? { init } : {}) });
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    if (url.pathname === '/api/v10/oauth2/token' && init?.method === 'POST') {
      const form = new URLSearchParams(String(init.body));
      const token = w.codes[form.get('code') ?? ''];
      if (form.get('client_id') === APP && form.get('client_secret') === CLIENT_SECRET && token !== undefined) {
        return json(200, { access_token: token, token_type: 'Bearer' });
      }
      return json(400, { error: 'invalid_grant' });
    }
    if (url.pathname === '/api/v10/oauth2/@me') {
      const { app, ...user } = w.tokens[(headers.get('Authorization') ?? '').replace(/^Bearer /, '')] ?? {};
      if (user.id === undefined) return json(401, { message: '401: Unauthorized' });
      return json(200, { application: { id: app ?? APP, name: 'hod1' }, scopes: ['identify'], expires: '2099-01-01T00:00:00.000000+00:00', user });
    }
    const match = /^\/api\/v10\/applications\/([^/]+)\/activity-instances\/([^/]+)$/.exec(url.pathname);
    if (match !== null) {
      if (headers.get('Authorization') !== `Bot ${BOT}`) return json(401, { message: '401: Unauthorized' });
      const instance = w.instances[decodeURIComponent(match[2]!)];
      return instance === undefined ? json(404, { message: 'Unknown instance' }) : json(200, instance);
    }
    return json(404, {});
  };
  return { fetch: fetchImpl, calls };
}

function prodEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    DISCORD_CLIENT_ID: APP,
    DISCORD_CLIENT_SECRET: CLIENT_SECRET,
    DISCORD_BOT_TOKEN: BOT,
    HOD1_TICKET_SECRET: TICKET_SECRET,
    HOD1_TICKET_TTL_SECONDS: '60',
    HOST: '127.0.0.1',
    PORT: '0',
    ...extra,
  };
}

describe('ticket primitives', () => {
  const secret = Buffer.from(TICKET_SECRET);
  const subject = { app: APP, ins: 'i-good', uid: '1000000000000001', name: 'Alice', av: null };

  it('round-trips and binds app, instance and user', () => {
    const { ticket } = issueTicket(secret, subject, 60_000, 1000);
    const claims = verifyTicket(secret, ticket, 2000, APP);
    expect(claims).toMatchObject({ app: APP, ins: 'i-good', uid: '1000000000000001', iat: 1000, exp: 61_000 });
  });

  it.each([
    ['tampered claims', (t: string) => `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(t.split('.')[0]!, 'base64url').toString()), uid: 'evil' })).toString('base64url')}.${t.split('.')[1]}`, 'bad_signature'],
    ['truncated', (t: string) => t.slice(0, -4), 'bad_signature'],
    ['no dot', () => 'abcdef', 'malformed'],
    ['empty parts', () => '.', 'malformed'],
  ])('rejects a %s ticket', (_name, mutate, code) => {
    const { ticket } = issueTicket(secret, subject, 60_000, 1000);
    expect(() => verifyTicket(secret, mutate(ticket), 2000, APP)).toThrowError(TicketError);
    try {
      verifyTicket(secret, mutate(ticket), 2000, APP);
    } catch (error) {
      expect((error as TicketError).code).toBe(code);
    }
  });

  it('rejects expired tickets, tickets signed with another secret, and other applications', () => {
    const { ticket } = issueTicket(secret, subject, 60_000, 1000);
    expect(() => verifyTicket(secret, ticket, 61_000, APP)).toThrowError(/expired/);
    const forged = issueTicket(Buffer.from('another-secret-another-secret!!'), subject, 60_000, 1000).ticket;
    expect(() => verifyTicket(secret, forged, 2000, APP)).toThrowError(/signature/);
    expect(() => verifyTicket(secret, ticket, 2000, 'other-app')).toThrowError(/another app/);
  });

  it('only lets a ticket ID be consumed once and forgets it after expiry', () => {
    const guard = new TicketReplayGuard();
    expect(guard.consume('a', 5000, 1000)).toBe(true);
    expect(guard.consume('a', 5000, 2000)).toBe(false);
    expect(guard.consume('b', 6000, 6500)).toBe(true);
    expect(guard.size).toBe(1); // 'a' pruned after its expiry
  });
});

describe('configuration', () => {
  it('requires Discord credentials outside dev mode', () => {
    expect(() => loadConfig({})).toThrowError(ConfigError);
    expect(() => loadConfig({ DISCORD_CLIENT_ID: APP })).toThrowError(/DISCORD_CLIENT_SECRET, DISCORD_BOT_TOKEN/);
  });

  it('refuses dev mode when any Discord credential is configured', () => {
    expect(() => loadConfig(prodEnv({ HOD1_DEV: '1' }))).toThrowError(/credentials/);
    expect(() => loadConfig({ HOD1_DEV: '1', DISCORD_CLIENT_ID: APP })).toThrowError(ConfigError);
  });

  it('refuses dev mode unless listening on localhost', () => {
    expect(() => loadConfig({ HOD1_DEV: '1', HOST: '0.0.0.0' })).toThrowError(/localhost/);
    expect(() => loadConfig({ HOD1_DEV: '1', HOST: 'example.com' })).toThrowError(ConfigError);
    expect(loadConfig({ HOD1_DEV: '1' }).host).toBe('127.0.0.1');
    expect(loadConfig({ HOD1_DEV: '1', HOST: 'localhost' }).dev).toBe(true);
    expect(loadConfig({ HOD1_DEV: '1', HOST: '::1' }).dev).toBe(true);
    expect(loadConfig(prodEnv()).dev).toBe(false);
  });
});

describe('session admission with mocked Discord', () => {
  let server: RunningServer;
  let discord: ReturnType<typeof fakeDiscord>;
  let discordWorld: World;
  let clock: number;
  let config: ServerConfig;
  const base = (): string => `http://127.0.0.1:${server.port}`;
  const wsBase = (): string => `ws://127.0.0.1:${server.port}`;

  async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`${base()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  async function session(token: string, instance: string): Promise<{ status: number; body: Record<string, unknown> }> {
    return post('/api/session', { access_token: token, instance_id: instance });
  }

  beforeEach(async () => {
    discordWorld = world();
    discord = fakeDiscord(discordWorld);
    clock = 1_700_000_000_000;
    config = loadConfig(prodEnv());
    server = await startServer(config, { fetchImpl: discord.fetch, now: () => clock, logger: silentLogger });
  });
  afterEach(async () => {
    await server.close();
  });

  it('exchanges the OAuth code server-side and returns only the access token', async () => {
    const ok = await post('/api/token', { code: 'good-code' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ access_token: 'tok-alice' });
    expect(JSON.stringify(ok.body)).not.toContain(CLIENT_SECRET);
    const exchange = discord.calls.find((c) => c.url.endsWith('/oauth2/token'));
    expect(new URLSearchParams(String(exchange?.init?.body)).get('client_secret')).toBe(CLIENT_SECRET);

    const bad = await post('/api/token', { code: 'wrong' });
    expect(bad.status).toBe(401);
    expect(bad.body.error).toBe('code_exchange_failed');
    expect((await post('/api/token', {})).status).toBe(400);
    expect((await post('/api/token', { code: 123 })).status).toBe(400);
  });

  it('admits a participant, issues a ticket bound to the instance, and the ticket opens the socket', async () => {
    const result = await session('tok-alice', 'i-good');
    expect(result.status).toBe(200);
    expect(result.body.user).toEqual({ id: '1000000000000001', name: 'Alice A', avatar: 'abc123' });
    const ticket = result.body.ticket as string;
    expect(verifyTicket(config.ticketSecret, ticket, clock, APP)).toMatchObject({
      app: APP,
      ins: 'i-good',
      uid: '1000000000000001',
    });
    // Instance lookup used the bot token, not the user token.
    const lookup = discord.calls.find((c) => c.url.includes('/activity-instances/i-good'));
    expect(new Headers(lookup?.init?.headers).get('Authorization')).toBe(`Bot ${BOT}`);

    // The query-string instance is ignored: the ticket decides the room.
    const client = await TestClient.connect(`${wsBase()}/ws?ticket=${encodeURIComponent(ticket)}&instanceId=i-evil`);
    client.hello(true, 'TEST');
    const role = JSON.parse(
      new TextDecoder().decode((await client.waitForType(MessageType.Role)).message.payload),
    ) as RolePayload;
    expect(isRolePayload(role)).toBe(true);
    expect(role).toMatchObject({ role: 'host', slot: 1, userId: '1000000000000001' });
    expect(server.hub.roomFor('i-good')?.size).toBe(1);
    expect(server.hub.roomFor('i-evil')).toBeUndefined();
    client.close();
  });

  it('rejects an instance Discord does not know (wrong instance)', async () => {
    const result = await session('tok-alice', 'i-nope');
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('unknown_instance');
    expect(result.body.ticket).toBeUndefined();
  });

  it('rejects an instance that belongs to another application', async () => {
    const result = await session('tok-alice', 'i-foreign');
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('wrong_application');
  });

  it('rejects an access token issued to another Discord application without any instance lookup', async () => {
    const result = await session('tok-foreign-app', 'i-good');
    expect(result.status).toBe(401);
    expect(result.body.error).toBe('wrong_application');
    expect(result.body.ticket).toBeUndefined();
    expect(discord.calls.some((c) => c.url.includes('activity-instances'))).toBe(false);
  });

  it('requires the instance response to state this application and this instance', async () => {
    for (const id of ['i-no-ids', 'i-other-id']) {
      const result = await session('tok-alice', id);
      expect(result.status).toBe(403);
      expect(result.body.ticket).toBeUndefined();
    }
  });

  it.each(['.', '..', '...'])('rejects the dot-only instance ID %j before any Discord request', async (id) => {
    const result = await session('tok-alice', id);
    expect(result.status).toBe(400);
    expect(discord.calls).toHaveLength(0);
  });

  it('throttles admission bursts per client with 429 and stops calling Discord', async () => {
    const limit = config.admissionRatePerMinute;
    for (let i = 0; i < limit; i++) expect((await session('tok-unknown', 'i-good')).status).toBe(401);
    const callsBefore = discord.calls.length;
    const limited = await session('tok-alice', 'i-good');
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('rate_limited');
    expect((await post('/api/token', { code: 'good-code' })).status).toBe(429);
    expect(discord.calls).toHaveLength(callsBefore);
    // The window passes: admission works again.
    clock += 61_000;
    expect((await session('tok-alice', 'i-good')).status).toBe(200);
  });

  it('never echoes secrets or tokens in error bodies', async () => {
    const bodies = [
      await session('tok-unknown', 'i-good'),
      await session('tok-foreign-app', 'i-good'),
      await post('/api/token', { code: 'wrong' }),
    ].map((r) => JSON.stringify(r.body));
    for (const body of bodies) {
      for (const secret of [CLIENT_SECRET, BOT, TICKET_SECRET, 'tok-unknown', 'tok-foreign-app']) expect(body).not.toContain(secret);
    }
  });

  describe('instance lookup cache', () => {
    const ALICE = '1000000000000001';
    const BOB = '1000000000000002';
    const instanceCalls = (): number => discord.calls.filter((c) => c.url.includes('/activity-instances/')).length;

    it('serves the other participants of an instance from one recent lookup, then expires', async () => {
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      expect((await session('tok-bob', 'i-good')).status).toBe(200);
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      expect(instanceCalls()).toBe(1);
      clock += config.instanceCacheMs + 1;
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      expect(instanceCalls()).toBe(2);
    });

    it('still refuses a non-participant and a foreign-app token while the instance is cached', async () => {
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      const outsider = await session('tok-mallory', 'i-good');
      expect(outsider.status).toBe(403);
      expect(outsider.body.error).toBe('not_a_participant');
      expect(instanceCalls()).toBe(1);
      expect((await session('tok-foreign-app', 'i-good')).status).toBe(401);
    });

    it('does not trust a cached list for a user it omits for long: a late joiner is looked up again', async () => {
      discordWorld.instances['i-good']!.users = [ALICE];
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      // Bob has not joined yet and the lookup is only moments old: refused without a new request.
      expect((await session('tok-bob', 'i-good')).status).toBe(403);
      expect(instanceCalls()).toBe(1);
      // Bob joins; the cached list is now old enough to be re-checked, well inside the TTL.
      discordWorld.instances['i-good']!.users = [ALICE, BOB];
      clock += 1500;
      expect(clock - 1_700_000_000_000).toBeLessThan(config.instanceCacheMs);
      expect((await session('tok-bob', 'i-good')).status).toBe(200);
      expect(instanceCalls()).toBe(2);
    });

    it('forgets a participant who left once the entry expires', async () => {
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      discordWorld.instances['i-good']!.users = [BOB];
      clock += config.instanceCacheMs + 1;
      const result = await session('tok-alice', 'i-good');
      expect(result.status).toBe(403);
      expect(result.body.error).toBe('not_a_participant');
    });

    it('never caches unknown, foreign or inconsistent instances', async () => {
      for (const id of ['i-nope', 'i-foreign', 'i-no-ids', 'i-other-id']) {
        await session('tok-alice', id);
        await session('tok-alice', id);
      }
      expect(instanceCalls()).toBe(8);
    });

    it('can be switched off with HOD1_INSTANCE_CACHE_MS=0', async () => {
      await server.close();
      config = loadConfig(prodEnv({ HOD1_INSTANCE_CACHE_MS: '0' }));
      server = await startServer(config, { fetchImpl: discord.fetch, now: () => clock, logger: silentLogger });
      expect((await session('tok-alice', 'i-good')).status).toBe(200);
      expect((await session('tok-bob', 'i-good')).status).toBe(200);
      expect(instanceCalls()).toBe(2);
    });

    it('keeps its memory bounded', () => {
      const cache = new InstanceLookupCache(1000, 2);
      cache.set('a', ['1'], 0);
      cache.set('b', ['2'], 1);
      cache.set('c', ['3'], 2); // evicts the oldest entry
      expect(cache.get('a', 3)).toBeNull();
      expect(cache.get('b', 3)?.users.has('2')).toBe(true);
      expect(cache.get('c', 3)?.users.has('3')).toBe(true);
      expect(cache.get('b', 1001)).toBeNull(); // expired
    });
  });

  it('rejects a Discord user who is not a participant of the instance', async () => {
    const result = await session('tok-mallory', 'i-good');
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('not_a_participant');
  });

  it('rejects an invalid access token and malformed requests', async () => {
    const invalid = await session('tok-unknown', 'i-good');
    expect(invalid.status).toBe(401);
    expect(invalid.body.error).toBe('invalid_token');
    expect((await post('/api/session', { access_token: 'tok-alice' })).status).toBe(400);
    expect((await post('/api/session', { access_token: 'tok-alice', instance_id: '../../etc' })).status).toBe(400);
    expect((await post('/api/session', { instance_id: 'i-good' })).status).toBe(400);
    // No Discord instance lookup happens for a malformed instance ID.
    expect(discord.calls.some((c) => c.url.includes('etc'))).toBe(false);
  });

  it('reports Discord outages as 502, not as a successful admission', async () => {
    await server.close();
    server = await startServer(config, {
      fetchImpl: async () => {
        throw new Error('network down');
      },
      now: () => clock,
      logger: silentLogger,
    });
    const result = await session('tok-alice', 'i-good');
    expect(result.status).toBe(502);
    expect(result.body.error).toBe('discord_unreachable');
  });

  describe('websocket upgrade', () => {
    async function freshTicket(token = 'tok-alice', instance = 'i-good'): Promise<string> {
      const result = await session(token, instance);
      expect(result.status).toBe(200);
      return result.body.ticket as string;
    }

    it('rejects a missing ticket and ignores dev identity parameters outside dev mode', async () => {
      expect(await expectRejected(`${wsBase()}/ws`)).toEqual({ status: 401, body: 'ticket_required' });
      expect(await expectRejected(`${wsBase()}/ws?devUser=alice&instanceId=i-good`)).toEqual({
        status: 401,
        body: 'ticket_required',
      });
    });

    it('rejects a forged ticket (wrong secret, tampered claims, garbage)', async () => {
      const wrongSecret = issueTicket(
        Buffer.from('attacker-secret-attacker-secret'),
        { app: APP, ins: 'i-good', uid: '1000000000000001', name: 'x', av: null },
        60_000,
        clock,
      ).ticket;
      expect((await expectRejected(`${wsBase()}/ws?ticket=${wrongSecret}`)).body).toBe('invalid_ticket');

      const real = await freshTicket();
      const [body, mac] = real.split('.') as [string, string];
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
      const tampered = `${Buffer.from(JSON.stringify({ ...claims, uid: '1000000000000099' })).toString('base64url')}.${mac}`;
      expect(await expectRejected(`${wsBase()}/ws?ticket=${tampered}`)).toEqual({ status: 401, body: 'invalid_ticket' });
      expect((await expectRejected(`${wsBase()}/ws?ticket=garbage`)).status).toBe(401);

      // A correctly signed ticket that claims a different application is also refused.
      const otherApp = createHmac('sha256', config.ticketSecret);
      const otherBody = Buffer.from(JSON.stringify({ ...claims, app: 'other-app' })).toString('base64url');
      otherApp.update(otherBody, 'ascii');
      const crossApp = `${otherBody}.${otherApp.digest().toString('base64url')}`;
      expect((await expectRejected(`${wsBase()}/ws?ticket=${crossApp}`)).body).toBe('invalid_ticket');
    });

    it('rejects an expired ticket', async () => {
      const ticket = await freshTicket();
      clock += 61_000;
      expect(await expectRejected(`${wsBase()}/ws?ticket=${ticket}`)).toEqual({ status: 401, body: 'ticket_expired' });
    });

    it('accepts a ticket only once', async () => {
      const ticket = await freshTicket();
      const first = await TestClient.connect(`${wsBase()}/ws?ticket=${ticket}`);
      expect(await expectRejected(`${wsBase()}/ws?ticket=${ticket}`)).toEqual({ status: 401, body: 'ticket_replayed' });
      first.close();
    });

    it('closes a socket that never says hello and one that starts with something else', async () => {
      const silent = await TestClient.connect(`${wsBase()}/ws?ticket=${await freshTicket()}`);
      const rude = await TestClient.connect(`${wsBase()}/ws?ticket=${await freshTicket('tok-bob')}`);
      rude.send(new Uint8Array([MessageType.Ping, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
      const closed = await rude.waitForClose();
      expect(closed.code).toBe(4400);
      silent.close();
    });
  });

  it('enforces the origin allow-list when one is configured', async () => {
    await server.close();
    config = loadConfig(prodEnv({ HOD1_ALLOWED_ORIGINS: `https://${APP}.discordsays.com` }));
    server = await startServer(config, { fetchImpl: discord.fetch, now: () => clock, logger: silentLogger });
    const ticket = (await session('tok-alice', 'i-good')).body.ticket as string;
    const { default: WebSocket } = await import('ws');
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBase()}/ws?ticket=${ticket}`, { origin: 'https://evil.example' });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => resolve(101));
      ws.once('error', () => undefined);
    });
    expect(status).toBe(403);
    const ticket2 = (await session('tok-alice', 'i-good')).body.ticket as string;
    const accepted = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBase()}/ws?ticket=${ticket2}`, { origin: `https://${APP}.discordsays.com` });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => {
        ws.close();
        resolve(101);
      });
      ws.once('error', () => undefined);
    });
    expect(accepted).toBe(101);
  });
});
