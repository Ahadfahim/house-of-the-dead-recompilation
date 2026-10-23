/**
 * Binary wire protocol (version 1).
 *
 * Every WebSocket message is one binary frame:
 *
 *   offset size field
 *   0      u8    type            (MessageType)
 *   1      u8    flags           (FLAG_* bits, meaning depends on type)
 *   2      u32   seq             per-sender, per-stream sequence number
 *   6      u32   timestamp       sender clock, milliseconds, wraps at 2^32
 *   10     u32   payload length  bytes that follow the header
 *   14     ...   payload
 *
 * All integers are big-endian. The payload is raw encoded media for
 * video/audio chunks, a fixed 7-byte record for input, and UTF-8 JSON for
 * every other message type.
 */

export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 14;
/** Hard upper bound for one payload. Generous for 1080p keyframes. */
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export const MessageType = {
  /** client -> server, first message after connect. JSON HelloPayload. */
  Hello: 1,
  /** server -> client. JSON RolePayload. */
  Role: 2,
  /** server -> client. JSON RosterPayload. */
  Roster: 3,
  /** guest/server -> host. Empty payload. Host must emit a keyframe soon. */
  KeyframeRequest: 4,
  /** host -> room. JSON VideoConfigPayload. */
  VideoConfig: 5,
  /** host -> room. Raw encoded video chunk. FLAG_KEYFRAME marks key chunks. */
  VideoChunk: 6,
  /** host -> room. JSON AudioConfigPayload. */
  AudioConfig: 7,
  /** host -> room. Raw encoded audio chunk. */
  AudioChunk: 8,
  /** guest -> server -> host. Fixed InputPayload record, slot stamped by server. */
  Input: 9,
  /** client -> server. Empty payload; header timestamp is echoed in Pong. */
  Ping: 10,
  /** server -> client. Echoes the Ping seq and timestamp. */
  Pong: 11,
  /** server -> client. JSON ErrorPayload. */
  Error: 12,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

/** VideoChunk: chunk is a keyframe (independently decodable). */
export const FLAG_KEYFRAME = 0x01;

const KNOWN_TYPES: ReadonlySet<number> = new Set(Object.values(MessageType));

export function isMessageType(value: number): value is MessageType {
  return KNOWN_TYPES.has(value);
}

/** Message types that only the room host may send (they are relayed to the room). */
export function isHostMediaType(type: number): boolean {
  return (
    type === MessageType.VideoConfig ||
    type === MessageType.VideoChunk ||
    type === MessageType.AudioConfig ||
    type === MessageType.AudioChunk
  );
}

export type ProtocolErrorCode =
  | 'short_header'
  | 'unknown_type'
  | 'length_mismatch'
  | 'payload_too_large'
  | 'bad_payload';

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  constructor(code: ProtocolErrorCode, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

export interface Message {
  type: MessageType;
  flags: number;
  seq: number;
  timestamp: number;
  /** View into the decoded buffer (not a copy). */
  payload: Uint8Array;
}

export interface MessageInit {
  type: MessageType;
  flags?: number;
  seq?: number;
  timestamp?: number;
  payload?: Uint8Array;
}

const EMPTY = new Uint8Array(0);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeMessage(init: MessageInit): Uint8Array {
  if (!isMessageType(init.type)) {
    throw new ProtocolError('unknown_type', `unknown message type ${String(init.type)}`);
  }
  const payload = init.payload ?? EMPTY;
  if (payload.byteLength > MAX_PAYLOAD_BYTES) {
    throw new ProtocolError('payload_too_large', `payload ${payload.byteLength} exceeds ${MAX_PAYLOAD_BYTES}`);
  }
  const out = new Uint8Array(HEADER_SIZE + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, init.type);
  view.setUint8(1, (init.flags ?? 0) & 0xff);
  view.setUint32(2, (init.seq ?? 0) >>> 0);
  view.setUint32(6, (init.timestamp ?? 0) >>> 0);
  view.setUint32(10, payload.byteLength);
  out.set(payload, HEADER_SIZE);
  return out;
}

export function decodeMessage(data: ArrayBuffer | ArrayBufferView): Message {
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.byteLength < HEADER_SIZE) {
    throw new ProtocolError('short_header', `frame has ${bytes.byteLength} bytes, header needs ${HEADER_SIZE}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  if (!isMessageType(type)) {
    throw new ProtocolError('unknown_type', `unknown message type ${type}`);
  }
  const length = view.getUint32(10);
  if (length > MAX_PAYLOAD_BYTES) {
    throw new ProtocolError('payload_too_large', `declared payload ${length} exceeds ${MAX_PAYLOAD_BYTES}`);
  }
  if (bytes.byteLength !== HEADER_SIZE + length) {
    throw new ProtocolError(
      'length_mismatch',
      `declared payload ${length} but frame carries ${bytes.byteLength - HEADER_SIZE}`,
    );
  }
  return {
    type,
    flags: view.getUint8(1),
    seq: view.getUint32(2),
    timestamp: view.getUint32(6),
    payload: bytes.subarray(HEADER_SIZE),
  };
}

export function encodeJsonMessage(
  type: MessageType,
  body: unknown,
  opts: { flags?: number; seq?: number; timestamp?: number } = {},
): Uint8Array {
  return encodeMessage({ type, ...opts, payload: textEncoder.encode(JSON.stringify(body)) });
}

export function decodeJsonPayload(message: Message): unknown {
  try {
    return JSON.parse(textDecoder.decode(message.payload));
  } catch {
    throw new ProtocolError('bad_payload', `message type ${message.type} has an invalid JSON payload`);
  }
}

export function isKeyframe(message: Pick<Message, 'type' | 'flags'>): boolean {
  return message.type === MessageType.VideoChunk && (message.flags & FLAG_KEYFRAME) !== 0;
}
