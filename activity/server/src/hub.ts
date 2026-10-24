import type { RawData, WebSocket } from 'ws';
import {
  CloseCode,
  HEADER_SIZE,
  MessageType,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeInput,
  decodeJsonPayload,
  decodeMessage,
  encodeJsonMessage,
  encodeMessage,
  isAudioConfigPayload,
  isHelloPayload,
  isHostMediaType,
  isKeyframe,
  isVideoConfigPayload,
  stampInputSlot,
  type Message,
  type RolePayload,
} from '@hod1/shared';
import type { MediaLimits } from './config';
import { decideRelay, newMediaState, type BackpressureConfig, type ClientMediaState, type MediaKind } from './backpressure';
import type { Logger } from './logger';
import { Room, RoomFullError, RoomManager, type Member } from './room';

export interface ClientIdentity {
  userId: string;
  name: string;
  avatar: string | null;
  instanceId: string;
}

export interface HubOptions {
  backpressure: BackpressureConfig;
  media: MediaLimits;
  maxRooms: number;
  maxRoomMembers: number;
  heartbeatIntervalMs: number;
  helloTimeoutMs: number;
  logger: Logger;
  now?: () => number;
}

/** Non-host clients only ever send hello, input, ping and keyframe requests: all tiny. */
const MAX_NON_HOST_FRAME_BYTES = 4096;

/** Largest WebSocket message the host may send: the biggest payload cap plus the frame header. */
export function maxHostFrameBytes(media: MediaLimits): number {
  return Math.max(media.maxVideoChunkBytes, media.maxAudioChunkBytes, media.maxConfigBytes) + HEADER_SIZE;
}

/**
 * Sets the largest message `ws` will accept from one socket. The `maxPayload` server option is
 * fixed per server and ws has no public per-socket setter, but its Receiver compares the declared
 * length with `_maxPayload` as soon as each frame header arrives, before any payload is buffered.
 * If a future ws version drops that field this does nothing and the size checks in `onMessage`,
 * which run after the whole frame has been received, remain the fallback.
 */
function setSocketMaxPayload(ws: WebSocket, bytes: number): void {
  const receiver = (ws as unknown as { _receiver?: { _maxPayload?: unknown } })._receiver;
  if (receiver !== undefined && receiver !== null && typeof receiver._maxPayload === 'number') {
    receiver._maxPayload = bytes;
  }
}
/** Minimum spacing between keyframe requests forwarded to one host. */
const KEYFRAME_REQUEST_MIN_INTERVAL_MS = 100;
const WS_OPEN = 1;

class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    now: number,
  ) {
    this.tokens = capacity;
    this.last = now;
  }

  take(now: number, cost = 1): boolean {
    const elapsed = Math.max(0, now - this.last);
    this.last = now;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.refillPerSecond);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

interface Client {
  ws: WebSocket;
  identity: ClientIdentity;
  alive: boolean;
  closed: boolean;
  helloTimer: NodeJS.Timeout | null;
  live: LiveRoom | null;
  member: Member | null;
  media: ClientMediaState;
  lastRoleKey: string;
  bucket: TokenBucket;
  notHostWarned: boolean;
  mediaWarned: boolean;
  /** Host-media byte budget; only consulted while this client is the host. */
  mediaBucket: TokenBucket;
}

interface LiveRoom {
  room: Room;
  clients: Map<number, Client>;
  videoConfig: Uint8Array | null;
  audioConfig: Uint8Array | null;
  lastKeyframeRequestAt: number;
  keyframeRequestSeq: number;
}

export interface HubStats {
  rooms: number;
  clients: number;
}

function sanitizeLabel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return cleaned === '' ? undefined : cleaned;
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export class RoomHub {
  private readonly rooms: RoomManager;
  private readonly lives = new Map<string, LiveRoom>();
  private readonly clients = new Set<Client>();
  private readonly now: () => number;
  private readonly hostFrameLimit: number;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private readonly opts: HubOptions) {
    this.rooms = new RoomManager(opts.maxRooms, opts.maxRoomMembers);
    this.now = opts.now ?? Date.now;
    this.hostFrameLimit = maxHostFrameBytes(opts.media);
  }

  start(): void {
    if (this.heartbeat !== null) return;
    this.heartbeat = setInterval(() => this.sweep(), this.opts.heartbeatIntervalMs);
    this.heartbeat.unref();
  }

  stats(): HubStats {
    return { rooms: this.lives.size, clients: this.clients.size };
  }

  /** Room view for tests and diagnostics. */
  roomFor(instanceId: string): Room | undefined {
    return this.rooms.get(instanceId);
  }

  closeAll(): void {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const client of this.clients) {
      if (client.helloTimer !== null) clearTimeout(client.helloTimer);
      client.ws.terminate();
    }
  }

  /** Called after the HTTP upgrade has been authorised. */
  attach(ws: WebSocket, identity: ClientIdentity): void {
    const client: Client = {
      ws,
      identity,
      alive: true,
      closed: false,
      helloTimer: null,
      live: null,
      member: null,
      media: newMediaState(),
      lastRoleKey: '',
      bucket: new TokenBucket(120, 240, this.now()),
      notHostWarned: false,
      mediaWarned: false,
      mediaBucket: new TokenBucket(this.opts.media.hostBurstBytes, this.opts.media.hostBytesPerSecond, this.now()),
    };
    this.clients.add(client);
    // Until hello succeeds, and for every non-host afterwards, ws refuses large frames as their header arrives.
    this.applyFrameLimit(client);
    client.helloTimer = setTimeout(() => {
      this.fail(client, CloseCode.HelloTimeout, 'hello_timeout', 'No hello received');
    }, this.opts.helloTimeoutMs);

    ws.on('message', (data, isBinary) => {
      client.alive = true;
      try {
        this.onMessage(client, data, isBinary);
      } catch (error) {
        this.opts.logger.error('message handler failed', error);
        this.fail(client, CloseCode.BadMessage, 'internal_error', 'Internal error');
      }
    });
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('error', (error) => {
      this.opts.logger.warn(`socket error for user ${identity.userId}: ${error.message}`);
    });
    ws.on('close', () => this.onClose(client));
  }

  /** Per-socket early size limit: only the current host may send media-sized frames. */
  private applyFrameLimit(client: Client): void {
    setSocketMaxPayload(client.ws, client.member?.role === 'host' ? this.hostFrameLimit : MAX_NON_HOST_FRAME_BYTES);
  }

  // ---- inbound -----------------------------------------------------------

  private onMessage(client: Client, data: RawData, isBinary: boolean): void {
    if (client.closed) return;
    if (!isBinary) {
      this.fail(client, 1003, 'binary_only', 'Only binary frames are accepted');
      return;
    }
    const frame = toBuffer(data);
    const member = client.member;
    if (member !== null && member.role !== 'host' && frame.byteLength > MAX_NON_HOST_FRAME_BYTES) {
      this.fail(client, 1009, 'frame_too_large', 'Frame too large for a non-host client');
      return;
    }
    if (member === null && frame.byteLength > MAX_NON_HOST_FRAME_BYTES) {
      this.fail(client, 1009, 'frame_too_large', 'Frame too large before hello');
      return;
    }

    let message: Message;
    try {
      message = decodeMessage(frame);
    } catch (error) {
      const reason = error instanceof ProtocolError ? error.code : 'bad_frame';
      this.fail(client, CloseCode.BadMessage, reason, 'Malformed frame');
      return;
    }

    if (member === null) {
      if (message.type !== MessageType.Hello) {
        this.fail(client, CloseCode.BadMessage, 'hello_required', 'First message must be hello');
        return;
      }
      this.onHello(client, message);
      return;
    }

    const live = client.live;
    if (live === null) return;

    if (isHostMediaType(message.type)) {
      if (member.role !== 'host') {
        if (!client.notHostWarned) {
          client.notHostWarned = true;
          this.sendError(client, 'not_host', 'Only the host may send media');
        }
        return;
      }
      this.relayHostMedia(live, client, frame, message);
      return;
    }

    switch (message.type) {
      case MessageType.Hello:
        this.sendError(client, 'already_joined', 'Hello was already received');
        return;
      case MessageType.Ping:
        if (!client.bucket.take(this.now())) return;
        this.send(client, encodeMessage({ type: MessageType.Pong, seq: message.seq, timestamp: message.timestamp }));
        return;
      case MessageType.KeyframeRequest:
        if (!client.bucket.take(this.now())) return;
        if (member.role !== 'host') this.requestKeyframe(live);
        return;
      case MessageType.Input:
        if (!client.bucket.take(this.now())) return;
        this.relayInput(live, member, frame, message);
        return;
      default:
        // Role/roster/pong/error are server-originated; ignore if a client echoes them.
        return;
    }
  }

  private onHello(client: Client, message: Message): void {
    let payload: unknown;
    try {
      payload = decodeJsonPayload(message);
    } catch {
      this.fail(client, CloseCode.BadMessage, 'bad_hello', 'Malformed hello');
      return;
    }
    if (!isHelloPayload(payload)) {
      this.fail(client, CloseCode.BadMessage, 'bad_hello', 'Malformed hello');
      return;
    }
    if (payload.protocol !== PROTOCOL_VERSION) {
      this.fail(client, CloseCode.BadMessage, 'unsupported_protocol', `Server speaks protocol ${PROTOCOL_VERSION}`);
      return;
    }
    if (client.helloTimer !== null) {
      clearTimeout(client.helloTimer);
      client.helloTimer = null;
    }

    const live = this.liveFor(client.identity.instanceId);
    if (live === null) {
      this.fail(client, CloseCode.ServerBusy, 'server_busy', 'Server is at its room limit');
      return;
    }

    const label = sanitizeLabel(payload.runtimeLabel);
    let result;
    try {
      result = live.room.join({
        userId: client.identity.userId,
        name: client.identity.name,
        avatar: client.identity.avatar,
        hasRuntime: payload.hasRuntime,
        ...(label !== undefined ? { runtimeLabel: label } : {}),
      });
    } catch (error) {
      if (error instanceof RoomFullError) {
        this.fail(client, CloseCode.RoomFull, 'room_full', 'Room is full');
        this.dropLiveIfEmpty(client.identity.instanceId);
        return;
      }
      throw error;
    }

    if (result.replaced !== null) {
      const old = live.clients.get(result.replaced.id);
      live.clients.delete(result.replaced.id);
      if (old !== undefined) {
        old.member = null;
        old.live = null;
        this.fail(old, CloseCode.Replaced, 'replaced', 'Replaced by a newer connection from the same user');
      }
    }

    client.member = result.member;
    client.live = live;
    live.clients.set(result.member.id, client);
    this.opts.logger.info(
      `user ${client.identity.userId} joined instance ${client.identity.instanceId} as ${result.member.role} (slot ${result.member.slot})`,
    );
    this.afterMembershipChange(live, result.hostChanged, client);
  }

  // ---- membership --------------------------------------------------------

  private liveFor(instanceId: string): LiveRoom | null {
    let live = this.lives.get(instanceId);
    if (live === undefined) {
      const room = this.rooms.getOrCreate(instanceId);
      if (room === null) return null;
      live = { room, clients: new Map(), videoConfig: null, audioConfig: null, lastKeyframeRequestAt: -Infinity, keyframeRequestSeq: 0 };
      this.lives.set(instanceId, live);
    }
    return live;
  }

  private dropLiveIfEmpty(instanceId: string): void {
    if (this.rooms.cleanup(instanceId)) this.lives.delete(instanceId);
  }

  private afterMembershipChange(live: LiveRoom, hostChanged: boolean, joined?: Client): void {
    if (hostChanged) {
      // Stream source changed: cached configs are stale and every decoder must resync.
      live.videoConfig = null;
      live.audioConfig = null;
      // A different host process: its first keyframe request must not be throttled by the last host's.
      live.lastKeyframeRequestAt = Number.NEGATIVE_INFINITY;
      for (const c of live.clients.values()) c.media = newMediaState();
    }

    const room = live.room;
    const roster = encodeJsonMessage(MessageType.Roster, room.roster());
    for (const c of live.clients.values()) {
      const member = c.member;
      if (member === null) continue;
      this.applyFrameLimit(c); // the host seat may have moved
      const role: RolePayload = {
        role: member.role,
        slot: member.slot,
        userId: member.userId,
        hostUserId: room.hostUserId,
      };
      const key = `${role.role}|${role.slot}|${role.hostUserId ?? ''}`;
      if (key !== c.lastRoleKey) {
        c.lastRoleKey = key;
        this.send(c, encodeJsonMessage(MessageType.Role, role));
      }
      this.send(c, roster);
    }

    if (joined !== undefined && joined.member?.role !== 'host') {
      if (live.videoConfig !== null) this.send(joined, live.videoConfig);
      if (live.audioConfig !== null) this.send(joined, live.audioConfig);
    }
    if (room.host !== null && (hostChanged || (joined !== undefined && joined.member?.role !== 'host'))) {
      // A new viewer (or a viewer of a new host) needs a keyframe to start decoding.
      this.requestKeyframe(live);
    }
  }

  private onClose(client: Client): void {
    client.closed = true;
    this.clients.delete(client);
    if (client.helloTimer !== null) clearTimeout(client.helloTimer);
    const live = client.live;
    const member = client.member;
    if (live === null || member === null) return;
    client.live = null;
    client.member = null;
    live.clients.delete(member.id);
    const result = live.room.leave(member.id);
    this.opts.logger.info(`user ${member.userId} left instance ${live.room.instanceId}`);
    if (live.room.size === 0) {
      this.dropLiveIfEmpty(live.room.instanceId);
      return;
    }
    if (result.member !== null) this.afterMembershipChange(live, result.hostChanged);
  }

  // ---- relay -------------------------------------------------------------

  private relayHostMedia(live: LiveRoom, host: Client, frame: Buffer, message: Message): void {
    const now = this.now();
    const limits = this.opts.media;
    const payloadBytes = message.payload.byteLength;
    const maxBytes =
      message.type === MessageType.VideoChunk
        ? limits.maxVideoChunkBytes
        : message.type === MessageType.AudioChunk
          ? limits.maxAudioChunkBytes
          : limits.maxConfigBytes;
    if (payloadBytes > maxBytes) {
      this.rejectHostMedia(host, 'media_too_large', `Payload of ${payloadBytes} bytes exceeds the ${maxBytes} byte limit for this message type`);
      return;
    }
    if (!host.mediaBucket.take(now, frame.byteLength)) {
      // Dropping video makes every later delta undecodable for viewers: have them wait for a keyframe.
      if (message.type === MessageType.VideoChunk) for (const c of live.clients.values()) c.media.needsKeyframe = true;
      this.rejectHostMedia(host, 'media_rate_limited', 'Host media exceeds the accepted byte rate');
      return;
    }
    let kind: MediaKind;
    switch (message.type) {
      case MessageType.VideoConfig: {
        if (!this.validConfig(host, message, isVideoConfigPayload)) return;
        live.videoConfig = Buffer.from(frame);
        kind = 'control';
        break;
      }
      case MessageType.AudioConfig: {
        if (!this.validConfig(host, message, isAudioConfigPayload)) return;
        live.audioConfig = Buffer.from(frame);
        kind = 'control';
        break;
      }
      case MessageType.VideoChunk:
        kind = isKeyframe(message) ? 'keyframe' : 'delta';
        break;
      default:
        kind = 'audio';
        break;
    }

    let wantKeyframe = false;
    for (const c of live.clients.values()) {
      if (c === host || c.ws.readyState !== WS_OPEN) continue;
      if (message.type === MessageType.VideoConfig) c.media.needsKeyframe = true;
      const decision = decideRelay(this.opts.backpressure, c.media, kind, c.ws.bufferedAmount, now);
      if (decision.action === 'send') {
        this.send(c, frame);
      } else if (decision.action === 'disconnect') {
        this.fail(c, CloseCode.TooSlow, 'too_slow', 'Cannot keep up with the stream');
      }
      if (decision.requestKeyframe) wantKeyframe = true;
    }
    if (wantKeyframe) this.requestKeyframe(live);
  }

  private rejectHostMedia(host: Client, code: string, message: string): void {
    if (host.mediaWarned) return;
    host.mediaWarned = true;
    this.sendError(host, code, message);
  }

  private validConfig(host: Client, message: Message, guard: (v: unknown) => boolean): boolean {
    try {
      if (guard(decodeJsonPayload(message))) return true;
    } catch {
      // fall through
    }
    this.sendError(host, 'bad_config', 'Invalid media configuration');
    return false;
  }

  private relayInput(live: LiveRoom, member: Member, frame: Buffer, message: Message): void {
    // The host's own input is applied locally; spectators have no slot.
    if (member.role === 'host' || member.slot === 0) return;
    const host = live.room.host;
    if (host === null) return;
    const hostClient = live.clients.get(host.id);
    if (hostClient === undefined) return;
    try {
      decodeInput(message);
    } catch {
      return;
    }
    // Never trust a client-claimed slot: overwrite with the server-assigned one.
    this.send(hostClient, stampInputSlot(frame, member.slot));
  }

  private requestKeyframe(live: LiveRoom): void {
    const host = live.room.host;
    if (host === null) return;
    const hostClient = live.clients.get(host.id);
    if (hostClient === undefined) return;
    const now = this.now();
    if (now - live.lastKeyframeRequestAt < KEYFRAME_REQUEST_MIN_INTERVAL_MS) return;
    live.lastKeyframeRequestAt = now;
    this.send(
      hostClient,
      encodeMessage({ type: MessageType.KeyframeRequest, seq: ++live.keyframeRequestSeq, timestamp: now }),
    );
  }

  // ---- outbound ----------------------------------------------------------

  private send(client: Client, data: Uint8Array): void {
    if (client.ws.readyState !== WS_OPEN) return;
    client.ws.send(data, { binary: true }, (error) => {
      if (error) client.ws.terminate();
    });
  }

  private sendError(client: Client, code: string, message: string): void {
    this.send(client, encodeJsonMessage(MessageType.Error, { code, message }));
  }

  private fail(client: Client, closeCode: number, code: string, message: string): void {
    if (client.closed) return;
    this.sendError(client, code, message);
    client.closed = true;
    try {
      client.ws.close(closeCode, code.slice(0, 100));
    } catch {
      client.ws.terminate();
    }
    // Some peers never answer a close handshake; force it shortly after.
    const timer = setTimeout(() => client.ws.terminate(), 2000);
    timer.unref();
    client.ws.once('close', () => clearTimeout(timer));
  }

  private sweep(): void {
    for (const client of this.clients) {
      if (!client.alive) {
        this.opts.logger.warn(`terminating unresponsive socket for user ${client.identity.userId}`);
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        client.ws.terminate();
      }
    }
  }
}
