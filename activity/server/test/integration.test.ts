import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CloseCode,
  MessageType,
  decodeInput,
  decodeMessage,
  encodeInput,
  encodeMessage,
  isRolePayload,
  isRosterPayload,
  isVideoConfigPayload,
  type RolePayload,
  type RosterPayload,
} from '@hod1/shared';
import { loadConfig } from '../src/config';
import { silentLogger } from '../src/logger';
import { startServer, type RunningServer } from '../src/server';
import { AUDIO_CONFIG, TestClient, VIDEO_CONFIG, audioChunk, expectRejected, videoChunk } from './helpers';
import { encodeJsonMessage } from '@hod1/shared';

/**
 * End-to-end through real sockets: the server runs in DEV mode (mock identities from
 * query params, loopback only) and a host plus guests connect with the ws library.
 */
describe('DEV mode end-to-end relay', () => {
  let server: RunningServer;
  const clients: TestClient[] = [];
  const url = (user: string, instance = 'room-1', name = user): string =>
    `ws://127.0.0.1:${server.port}/ws?devUser=${user}&devName=${name}&instanceId=${instance}`;

  async function join(user: string, hasRuntime: boolean, instance = 'room-1', label?: string): Promise<TestClient> {
    const client = await TestClient.connect(url(user, instance));
    clients.push(client);
    client.hello(hasRuntime, label);
    await client.waitForType(MessageType.Role);
    return client;
  }
  const role = (c: TestClient, nth = 1): RolePayload => {
    const payload = c.json(c.ofType(MessageType.Role)[nth - 1]!);
    expect(isRolePayload(payload)).toBe(true);
    return payload as RolePayload;
  };
  const lastRoster = (c: TestClient): RosterPayload => {
    const payload = c.json(c.ofType(MessageType.Roster).at(-1)!);
    expect(isRosterPayload(payload)).toBe(true);
    return payload as RosterPayload;
  };

  beforeEach(async () => {
    server = await startServer(loadConfig({ HOD1_DEV: '1', PORT: '0' }), { logger: silentLogger });
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await server.close();
  });

  it('runs the server on loopback only in dev mode', () => {
    expect(server.host).toBe('127.0.0.1');
  });

  it('relays host media to guest and spectators and guest input to the host with the server-assigned slot', async () => {
    const host = await join('alice', true, 'room-1', 'TEST FIXTURE');
    expect(role(host)).toMatchObject({ role: 'host', slot: 1, userId: 'alice', hostUserId: 'alice' });

    const guest = await join('bob', false);
    expect(role(guest)).toMatchObject({ role: 'guest', slot: 2, userId: 'bob', hostUserId: 'alice' });

    // The host learns about the guest and is asked for a keyframe so the guest can start decoding.
    await host.waitForType(MessageType.KeyframeRequest);
    await host.waitUntil(() => lastRoster(host).members.length === 2);
    expect(lastRoster(host).members.map((m) => [m.userId, m.slot, m.hasRuntime])).toEqual([
      ['alice', 1, true],
      ['bob', 2, false],
    ]);
    expect(lastRoster(host).members[0]!.runtimeLabel).toBe('TEST FIXTURE');

    // --- host -> guest media, byte-identical and in order -------------------------------
    const sent = [
      encodeJsonMessage(MessageType.VideoConfig, VIDEO_CONFIG, { seq: 1 }),
      encodeJsonMessage(MessageType.AudioConfig, AUDIO_CONFIG, { seq: 1 }),
      videoChunk(1, true, 500),
      audioChunk(1),
      videoChunk(2, false, 120),
      audioChunk(2),
      videoChunk(3, false, 120),
    ];
    for (const frame of sent) host.send(frame);
    await guest.waitUntil(() => guest.ofType(MessageType.VideoChunk).length === 3 && guest.ofType(MessageType.AudioChunk).length === 2);

    const mediaTypes: number[] = [
      MessageType.VideoConfig,
      MessageType.AudioConfig,
      MessageType.VideoChunk,
      MessageType.AudioChunk,
    ];
    const relayed = guest.received.filter((r) => mediaTypes.includes(r.message.type));
    expect(relayed.map((r) => Buffer.from(r.frame).toString('hex'))).toEqual(
      sent.map((f) => Buffer.from(f).toString('hex')),
    );
    expect(isVideoConfigPayload(guest.json(guest.ofType(MessageType.VideoConfig)[0]!))).toBe(true);
    expect(guest.ofType(MessageType.VideoChunk).map((r) => r.message.seq)).toEqual([1, 2, 3]);
    expect(guest.ofType(MessageType.VideoChunk)[0]!.message.flags & 1).toBe(1);
    // Host media never echoes back to the host.
    expect(host.ofType(MessageType.VideoChunk)).toHaveLength(0);

    // --- a late spectator gets the cached configs and a keyframe request goes to the host ---
    const keyframeRequests = host.ofType(MessageType.KeyframeRequest).length;
    await new Promise((r) => setTimeout(r, 120)); // clear the server-side request throttle
    const spectator = await join('carol', false);
    expect(role(spectator)).toMatchObject({ role: 'spectator', slot: 0 });
    await spectator.waitForType(MessageType.VideoConfig);
    await spectator.waitForType(MessageType.AudioConfig);
    await host.waitUntil(() => host.ofType(MessageType.KeyframeRequest).length > keyframeRequests);
    host.send(videoChunk(4, true, 300));
    await spectator.waitForType(MessageType.VideoChunk);
    expect(spectator.ofType(MessageType.VideoChunk)[0]!.message.seq).toBe(4);

    // --- guest -> host input: slot is stamped by the server, never trusted -------------
    const input = { aimX: 1234, aimY: 54321, trigger: true, reload: false, start: false };
    guest.send(encodeInput(input, { seq: 77, timestamp: 4242, edges: 0b001, slot: 1 })); // claims slot 1
    const received = await host.waitForType(MessageType.Input);
    expect(received.message.seq).toBe(77);
    expect(received.message.timestamp).toBe(4242);
    expect(decodeInput(received.message)).toEqual({ ...input, slot: 2, edges: 0b001 });

    // Spectator input is dropped; guest input only ever reaches the host.
    spectator.send(encodeInput(input, { seq: 1, timestamp: 1, edges: 1, slot: 2 }));
    guest.send(encodeInput({ ...input, trigger: false }, { seq: 78, timestamp: 4300, edges: 0b001 }));
    await host.waitUntil(() => host.ofType(MessageType.Input).length === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(host.ofType(MessageType.Input).map((r) => r.message.seq)).toEqual([77, 78]);
    expect(guest.ofType(MessageType.Input)).toHaveLength(0);
    expect(spectator.ofType(MessageType.Input)).toHaveLength(0);

    // --- non-hosts cannot inject media ------------------------------------------------
    guest.send(videoChunk(99, true));
    await guest.waitForType(MessageType.Error);
    await new Promise((r) => setTimeout(r, 50));
    expect(spectator.ofType(MessageType.VideoChunk).map((r) => r.message.seq)).toEqual([4]);
    expect(host.ofType(MessageType.VideoChunk)).toHaveLength(0);
  });

  it('answers ping with pong, echoing seq and timestamp', async () => {
    const guest = await join('bob', false);
    guest.send(encodeMessage({ type: MessageType.Ping, seq: 9, timestamp: 123456 }));
    const pong = await guest.waitForType(MessageType.Pong);
    expect(pong.message).toMatchObject({ seq: 9, timestamp: 123456 });
  });

  it('re-elects a host with a runtime when the host leaves, keeping the guest in slot 2', async () => {
    const alice = await join('alice', true);
    const bob = await join('bob', false);
    const dave = await join('dave', true); // second runtime holder: spectator while alice hosts
    expect(role(dave)).toMatchObject({ role: 'spectator', slot: 0 });

    alice.send(encodeJsonMessage(MessageType.VideoConfig, VIDEO_CONFIG));
    await bob.waitForType(MessageType.VideoConfig);

    alice.close();
    await dave.waitUntil(() => dave.ofType(MessageType.Role).length === 2);
    expect(role(dave, 2)).toMatchObject({ role: 'host', slot: 1, hostUserId: 'dave' });
    await bob.waitUntil(() => lastRoster(bob).hostUserId === 'dave');
    expect(lastRoster(bob).members.map((m) => [m.userId, m.role, m.slot])).toEqual([
      ['bob', 'guest', 2],
      ['dave', 'host', 1],
    ]);
    // The new host is asked for a keyframe, and bob does not see alice's stale config again.
    await dave.waitForType(MessageType.KeyframeRequest);

    // Media now flows from dave; alice's cached config was discarded.
    dave.send(encodeJsonMessage(MessageType.VideoConfig, { ...VIDEO_CONFIG, width: 320 }));
    dave.send(videoChunk(1, true));
    await bob.waitUntil(() => bob.ofType(MessageType.VideoChunk).length === 1);
    const configs = bob.ofType(MessageType.VideoConfig).map((r) => (bob.json(r) as { width: number }).width);
    expect(configs).toEqual([640, 320]);

    // Input now goes to the new host.
    bob.send(encodeInput({ aimX: 5, aimY: 6, trigger: false, reload: true, start: false }, { seq: 1, timestamp: 1, edges: 2 }));
    const input = await dave.waitForType(MessageType.Input);
    expect(decodeInput(input.message)).toMatchObject({ slot: 2, reload: true, aimX: 5, aimY: 6 });
  });

  it('keeps instances isolated from each other', async () => {
    const a = await join('alice', true, 'room-a');
    const b = await join('bob', true, 'room-b');
    expect(role(a)).toMatchObject({ role: 'host', slot: 1 });
    expect(role(b)).toMatchObject({ role: 'host', slot: 1 });
    a.send(videoChunk(1, true));
    await new Promise((r) => setTimeout(r, 100));
    expect(b.ofType(MessageType.VideoChunk)).toHaveLength(0);
    expect(server.hub.stats().rooms).toBe(2);
  });

  it('replaces an older connection of the same user and cleans rooms up when everyone leaves', async () => {
    const first = await join('alice', true);
    const second = await join('alice', true);
    const closed = await first.waitForClose();
    expect(closed.code).toBe(CloseCode.Replaced);
    expect(role(second)).toMatchObject({ role: 'host', slot: 1 });
    expect(server.hub.roomFor('room-1')?.size).toBe(1);

    second.close();
    await first.waitUntil(() => server.hub.stats().rooms === 0, 3000, 'room cleanup');
    expect(server.hub.stats()).toEqual({ rooms: 0, clients: 0 });
  });

  it('refuses dev identities from proxies and non-local browser origins while allowing local frontends and CLI clients', async () => {
    const { default: WebSocket } = await import('ws');
    const attempt = (headers: Record<string, string>): Promise<{ status: number; body: string }> =>
      new Promise((resolve) => {
        const ws = new WebSocket(url('mallory'), { headers });
        ws.once('open', () => {
          ws.close();
        });
        ws.once('close', () => resolve({ status: 101, body: '' }));
        ws.once('unexpected-response', (_req, res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        ws.once('error', () => resolve({ status: 0, body: 'connection_error' }));
      });
    const cases: Record<string, string>[] = [
      { 'X-Forwarded-For': '203.0.113.9' },
      { Forwarded: 'for=203.0.113.9;proto=https' },
      { 'CF-Connecting-IP': '203.0.113.9' },
      { 'X-Real-IP': '203.0.113.9' },
      { Host: 'abc123.trycloudflare.com' },
      { Host: 'abc123.ngrok-free.app' },
      { Origin: 'https://attacker.example' },
      { Origin: 'http://localhost.attacker.example:5173' },
      { Origin: 'null' },
      { Origin: 'not-an-origin' },
      { Origin: 'http://localhost:5173/path' },
    ];
    for (const headers of cases) {
      expect(await attempt(headers), JSON.stringify(headers)).toEqual({ status: 403, body: 'dev_mode_loopback_only' });
    }
    // Browsers commonly serve the local client from a different development port than the WS server.
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:3000', 'http://[::1]:5173']) {
      expect(await attempt({ Origin: origin }), origin).toEqual({ status: 101, body: '' });
    }
    // Existing automated/native CLI clients have no Origin header and still use direct loopback dev mode.
    expect(await attempt({})).toEqual({ status: 101, body: '' });
  });

  it('keeps the guest in slot 2 when the guest reconnects, and the host seat when the host reconnects', async () => {
    const host = await join('host', true);
    const guest = await join('guest', false);
    const spectator = await join('spec', false);
    expect(role(guest)).toMatchObject({ role: 'guest', slot: 2 });

    const guestAgain = await join('guest', false);
    expect((await guest.waitForClose()).code).toBe(CloseCode.Replaced);
    expect(role(guestAgain)).toMatchObject({ role: 'guest', slot: 2 });
    await spectator.waitUntil(() => lastRoster(spectator).members.some((m) => m.userId === 'guest' && m.slot === 2), 3000, 'guest roster');
    expect(lastRoster(spectator).members.find((m) => m.userId === 'spec')).toMatchObject({ role: 'spectator', slot: 0 });
    expect(spectator.ofType(MessageType.Role)).toHaveLength(1); // the spectator was never promoted

    const hostAgain = await join('host', true);
    expect((await host.waitForClose()).code).toBe(CloseCode.Replaced);
    expect(role(hostAgain)).toMatchObject({ role: 'host', slot: 1, hostUserId: 'host' });
    await guestAgain.waitUntil(() => lastRoster(guestAgain).hostUserId === 'host', 3000, 'roster after host reconnect');
    expect(guestAgain.ofType(MessageType.Role)).toHaveLength(1); // role unchanged for the guest
  });

  /**
   * Writes only the header of a masked binary frame that declares `declaredBytes` of payload, then stops.
   * A server that enforces its size limit per frame header closes at once; one that only checks the
   * assembled message would sit waiting for a payload that never comes.
   */
  function sendOversizedHeader(client: TestClient, declaredBytes: number): void {
    const header = Buffer.alloc(2 + 8 + 4);
    header[0] = 0x82; // FIN, binary
    header[1] = 0x80 | 127; // masked, 64-bit length follows
    header.writeBigUInt64BE(BigInt(declaredBytes), 2);
    (client.ws as unknown as { _socket: Duplex })._socket.write(header);
  }

  it('closes a socket that declares a large frame before hello, without waiting for the payload', async () => {
    const early = await TestClient.connect(url('early'));
    clients.push(early);
    sendOversizedHeader(early, 64 * 1024);
    expect((await early.waitForClose()).code).toBe(1009);
    expect(server.hub.stats().clients).toBe(0);
  });

  it('closes a guest or spectator that declares a media-sized frame, but lets the host send one', async () => {
    const host = await join('host', true);
    const guest = await join('guest', false);
    const spectator = await join('spectator', false);

    sendOversizedHeader(guest, 64 * 1024);
    expect((await guest.waitForClose()).code).toBe(1009);
    sendOversizedHeader(spectator, 5 * 1024 * 1024);
    expect((await spectator.waitForClose()).code).toBe(1009);

    // The host's limit is the media cap, so a large keyframe goes through to the remaining viewer.
    const viewer = await join('viewer', false);
    const keyframe = videoChunk(1, true, 600 * 1024);
    host.send(keyframe);
    const relayed = await viewer.waitForType(MessageType.VideoChunk);
    expect(relayed.frame.byteLength).toBe(keyframe.byteLength);
    expect(host.closeInfo).toBeNull();
  });

  it('moves the larger limit with the host seat when the host leaves', async () => {
    const first = await join('first', true);
    const second = await join('second', true); // spectator with a runtime, next in line
    first.close();
    await first.waitForClose();
    await second.waitUntil(() => second.ofType(MessageType.Role).length >= 2, 3000, 'promotion');
    expect(role(second, 2)).toMatchObject({ role: 'host' });
    const viewer = await join('viewer', false);
    second.send(videoChunk(1, true, 600 * 1024));
    await viewer.waitForType(MessageType.VideoChunk);
    expect(second.closeInfo).toBeNull();
    // A demoted-by-reconnect or ordinary guest never gets that limit: a plain viewer is still capped.
    sendOversizedHeader(viewer, 64 * 1024);
    expect((await viewer.waitForClose()).code).toBe(1009);
  });

  it('disconnects a host whose keyframe exceeds the cap, and never disconnects the viewers', async () => {
    const host = await join('host', true);
    const guest = await join('guest', false);
    host.send(videoChunk(1, true, 5 * 1024 * 1024));
    expect((await host.waitForClose()).code).toBe(1009);
    await new Promise((r) => setTimeout(r, 100));
    expect(guest.closeInfo).toBeNull();
    expect(guest.ofType(MessageType.VideoChunk)).toHaveLength(0);
  });

  it('rejects malformed frames, bad hellos, and unknown dev identities', async () => {
    const garbage = await TestClient.connect(url('mallory'));
    clients.push(garbage);
    garbage.send(new Uint8Array([1, 2, 3]));
    expect((await garbage.waitForClose()).code).toBe(CloseCode.BadMessage);

    const wrongProtocol = await TestClient.connect(url('eve'));
    clients.push(wrongProtocol);
    wrongProtocol.send(encodeJsonMessage(MessageType.Hello, { protocol: 99, hasRuntime: true }));
    expect((await wrongProtocol.waitForClose()).code).toBe(CloseCode.BadMessage);

    expect((await expectRejected(`ws://127.0.0.1:${server.port}/ws?devUser=bad%20name!`)).status).toBe(400);
    expect((await expectRejected(`ws://127.0.0.1:${server.port}/ws`)).status).toBe(401);
    expect((await expectRejected(`ws://127.0.0.1:${server.port}/nope?devUser=x`)).status).toBe(404);
  });

  it('closes sockets that never say hello', async () => {
    await server.close();
    server = await startServer({ ...loadConfig({ HOD1_DEV: '1', PORT: '0' }), helloTimeoutMs: 100 }, { logger: silentLogger });
    const idle = await TestClient.connect(url('idle'));
    clients.push(idle);
    expect((await idle.waitForClose()).code).toBe(CloseCode.HelloTimeout);
  });

  it('serves a health endpoint and the dev flag in /api/config', async () => {
    const health = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    expect(await health.json()).toEqual({ ok: true });
    const cfg = (await (await fetch(`http://127.0.0.1:${server.port}/api/config`)).json()) as { dev: boolean };
    expect(cfg.dev).toBe(true);
    // Without Discord credentials the Discord-backed endpoints are unavailable, not open.
    const token = await fetch(`http://127.0.0.1:${server.port}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'x' }),
    });
    expect(token.status).toBe(503);
  });

  it('serves /runtime/berrry and /runtime/hod1 on the same origin when HOD1_RUNTIME_DIST exists', async () => {
    const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'hod1-runtime-dist-'));
    try {
      const berrryDir = path.join(tmpRuntime, 'berrry', 'build');
      const hod1Dir = path.join(tmpRuntime, 'hod1');
      fs.mkdirSync(berrryDir, { recursive: true });
      fs.mkdirSync(hod1Dir, { recursive: true });
      fs.writeFileSync(path.join(tmpRuntime, 'berrry', 'index.html'), '<!doctype html><canvas id="screen"></canvas>');
      fs.writeFileSync(path.join(tmpRuntime, 'berrry', 'build-info.js'), 'window.WINE_BUILD = "test";\n');
      fs.writeFileSync(path.join(berrryDir, 'wine-assembly.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
      fs.writeFileSync(path.join(hod1Dir, 'index.js'), 'export class Hod1Runtime {}\n');

      await server.close();
      server = await startServer(
        loadConfig({ HOD1_DEV: '1', PORT: '0', HOD1_RUNTIME_DIST: tmpRuntime }),
        { logger: silentLogger },
      );

      const pageRes = await fetch(`http://127.0.0.1:${server.port}/runtime/berrry/index.html`);
      expect(pageRes.status).toBe(200);
      // The runtime page is framed by the Activity, whose top frame is discord.com: a SAMEORIGIN
      // X-Frame-Options (checked against every ancestor) or a frame-ancestors CSP would block it.
      expect(pageRes.headers.get('x-frame-options')).toBeNull();
      expect(pageRes.headers.get('content-security-policy') ?? '').not.toContain('frame-ancestors');
      expect(pageRes.headers.get('cache-control')).toContain('no-cache');
      expect(await pageRes.text()).toContain('<canvas id="screen">');

      const wasmRes = await fetch(`http://127.0.0.1:${server.port}/runtime/berrry/build/wine-assembly.wasm`);
      expect(wasmRes.status).toBe(200);
      expect(wasmRes.headers.get('content-type')).toContain('application/wasm');

      const adapterRes = await fetch(`http://127.0.0.1:${server.port}/runtime/hod1/index.js`);
      expect(adapterRes.status).toBe(200);
      expect(adapterRes.headers.get('content-type')).toContain('text/javascript');
      expect(await adapterRes.text()).toContain('export class Hod1Runtime');

      const missingRes = await fetch(`http://127.0.0.1:${server.port}/runtime/hod1/missing.js`);
      expect(missingRes.status).toBe(404);
      expect(await missingRes.json()).toMatchObject({ error: 'runtime_not_built' });
    } finally {
      fs.rmSync(tmpRuntime, { recursive: true, force: true });
    }
  });

  it('decodes every frame the server sends with the shared protocol', async () => {
    const host = await join('alice', true);
    await join('bob', false);
    await host.waitUntil(() => host.ofType(MessageType.Roster).length >= 2);
    for (const r of host.received) expect(() => decodeMessage(r.frame)).not.toThrow();
  });
});
