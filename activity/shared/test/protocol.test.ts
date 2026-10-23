import { describe, expect, it } from 'vitest';
import {
  AIM_MAX,
  FLAG_KEYFRAME,
  HEADER_SIZE,
  INPUT_PAYLOAD_SIZE,
  MAX_PAYLOAD_BYTES,
  MessageType,
  ProtocolError,
  buttonEdges,
  decodeInput,
  decodeJsonPayload,
  decodeMessage,
  encodeInput,
  encodeJsonMessage,
  encodeMessage,
  isHelloPayload,
  isKeyframe,
  isRosterPayload,
  quantizeAim,
  stampInputSlot,
  aimToNormalized,
  type MessageInit,
} from '../src';

const allTypes = Object.values(MessageType);

describe('binary protocol header', () => {
  it('uses a 14 byte big-endian header: type, flags, seq, timestamp, length', () => {
    const frame = encodeMessage({
      type: MessageType.VideoChunk,
      flags: FLAG_KEYFRAME,
      seq: 0x01020304,
      timestamp: 0x0a0b0c0d,
      payload: new Uint8Array([9, 8, 7]),
    });
    expect(HEADER_SIZE).toBe(14);
    expect(frame.byteLength).toBe(HEADER_SIZE + 3);
    expect([...frame.subarray(0, HEADER_SIZE)]).toEqual([
      MessageType.VideoChunk,
      FLAG_KEYFRAME,
      0x01, 0x02, 0x03, 0x04,
      0x0a, 0x0b, 0x0c, 0x0d,
      0, 0, 0, 3,
    ]);
    expect([...frame.subarray(HEADER_SIZE)]).toEqual([9, 8, 7]);
  });

  it.each(allTypes)('round-trips message type %i', (type) => {
    const init: MessageInit = {
      type,
      flags: 0x81,
      seq: 4_000_000_000,
      timestamp: 4_294_967_295,
      payload: Uint8Array.from({ length: 300 }, (_, i) => i & 0xff),
    };
    const decoded = decodeMessage(encodeMessage(init));
    expect(decoded.type).toBe(type);
    expect(decoded.flags).toBe(0x81);
    expect(decoded.seq).toBe(4_000_000_000);
    expect(decoded.timestamp).toBe(4_294_967_295);
    expect([...decoded.payload]).toEqual([...init.payload!]);
  });

  it('round-trips an empty payload and defaults', () => {
    const decoded = decodeMessage(encodeMessage({ type: MessageType.Ping }));
    expect(decoded).toMatchObject({ type: MessageType.Ping, flags: 0, seq: 0, timestamp: 0 });
    expect(decoded.payload.byteLength).toBe(0);
  });

  it('wraps seq and timestamp to u32', () => {
    const decoded = decodeMessage(encodeMessage({ type: MessageType.Pong, seq: 2 ** 32 + 5, timestamp: -1 }));
    expect(decoded.seq).toBe(5);
    expect(decoded.timestamp).toBe(0xffffffff);
  });

  it('decodes from ArrayBuffer and from offset views without copying the payload', () => {
    const frame = encodeMessage({ type: MessageType.AudioChunk, seq: 7, payload: new Uint8Array([1, 2, 3, 4]) });
    const padded = new Uint8Array(frame.byteLength + 10);
    padded.set(frame, 5);
    const view = padded.subarray(5, 5 + frame.byteLength);
    const fromView = decodeMessage(view);
    expect(fromView.seq).toBe(7);
    expect(fromView.payload.buffer).toBe(padded.buffer);
    expect([...fromView.payload]).toEqual([1, 2, 3, 4]);
    expect(decodeMessage(frame.slice().buffer).type).toBe(MessageType.AudioChunk);
  });

  it('rejects malformed frames', () => {
    expect(() => decodeMessage(new Uint8Array(5))).toThrowError(ProtocolError);
    const unknown = encodeMessage({ type: MessageType.Ping });
    unknown[0] = 200;
    expect(() => decodeMessage(unknown)).toThrowError(/unknown message type/);
    const truncated = encodeMessage({ type: MessageType.Roster, payload: new Uint8Array(10) }).slice(0, -1);
    try {
      decodeMessage(truncated);
      expect.unreachable();
    } catch (error) {
      expect((error as ProtocolError).code).toBe('length_mismatch');
    }
    const trailing = new Uint8Array(HEADER_SIZE + 2);
    trailing.set(encodeMessage({ type: MessageType.Ping }));
    expect(() => decodeMessage(trailing)).toThrowError(/declared payload 0/);
  });

  it('rejects an oversized declared length before looking at the body', () => {
    const frame = encodeMessage({ type: MessageType.Ping });
    new DataView(frame.buffer).setUint32(10, MAX_PAYLOAD_BYTES + 1);
    try {
      decodeMessage(frame);
      expect.unreachable();
    } catch (error) {
      expect((error as ProtocolError).code).toBe('payload_too_large');
    }
  });

  it('rejects unknown types and oversize payloads when encoding', () => {
    expect(() => encodeMessage({ type: 99 as never })).toThrowError(ProtocolError);
    expect(() =>
      encodeMessage({ type: MessageType.VideoChunk, payload: new Uint8Array(MAX_PAYLOAD_BYTES + 1) }),
    ).toThrowError(/exceeds/);
  });

  it('flags keyframes only on video chunks', () => {
    expect(isKeyframe({ type: MessageType.VideoChunk, flags: FLAG_KEYFRAME })).toBe(true);
    expect(isKeyframe({ type: MessageType.VideoChunk, flags: 0 })).toBe(false);
    expect(isKeyframe({ type: MessageType.AudioChunk, flags: FLAG_KEYFRAME })).toBe(false);
  });
});

describe('JSON payload helpers', () => {
  it('round-trips unicode JSON and validates payload guards', () => {
    const hello = { protocol: 1, hasRuntime: true, runtimeLabel: 'TEST FIXTURE – not the game' };
    const decoded = decodeJsonPayload(decodeMessage(encodeJsonMessage(MessageType.Hello, hello)));
    expect(decoded).toEqual(hello);
    expect(isHelloPayload(decoded)).toBe(true);
    expect(isHelloPayload({ protocol: 1 })).toBe(false);
    expect(
      isRosterPayload({
        hostUserId: null,
        members: [{ userId: 'a', name: 'A', avatar: null, role: 'spectator', slot: 0, hasRuntime: false }],
      }),
    ).toBe(true);
    expect(isRosterPayload({ hostUserId: null, members: [{ userId: 'a' }] })).toBe(false);
  });

  it('throws ProtocolError for invalid JSON or invalid UTF-8', () => {
    const bad = decodeMessage(encodeMessage({ type: MessageType.Hello, payload: new TextEncoder().encode('{nope') }));
    expect(() => decodeJsonPayload(bad)).toThrowError(ProtocolError);
    const badUtf8 = decodeMessage(encodeMessage({ type: MessageType.Hello, payload: new Uint8Array([0xff, 0xfe]) }));
    expect(() => decodeJsonPayload(badUtf8)).toThrowError(ProtocolError);
  });
});

describe('input record', () => {
  it('round-trips fixed-point aim and buttons', () => {
    const frame = encodeInput(
      { aimX: 0, aimY: AIM_MAX, trigger: true, reload: false, start: true },
      { seq: 12, timestamp: 3456, edges: 0b101 },
    );
    expect(frame.byteLength).toBe(HEADER_SIZE + INPUT_PAYLOAD_SIZE);
    const message = decodeMessage(frame);
    expect(message).toMatchObject({ type: MessageType.Input, seq: 12, timestamp: 3456 });
    expect(decodeInput(message)).toEqual({
      slot: 0,
      aimX: 0,
      aimY: AIM_MAX,
      trigger: true,
      reload: false,
      start: true,
      edges: 0b101,
    });
  });

  it('clamps out-of-range aim and rejects wrong payload sizes', () => {
    const message = decodeMessage(
      encodeInput({ aimX: -50, aimY: 99999, trigger: false, reload: true, start: false }, { seq: 1, timestamp: 1, edges: 0 }),
    );
    expect(decodeInput(message)).toMatchObject({ aimX: 0, aimY: AIM_MAX, reload: true });
    const wrong = decodeMessage(encodeMessage({ type: MessageType.Input, payload: new Uint8Array(3) }));
    expect(() => decodeInput(wrong)).toThrowError(ProtocolError);
  });

  it('stamps the slot on a copy and leaves the original untouched', () => {
    const original = encodeInput(
      { aimX: 100, aimY: 200, trigger: true, reload: false, start: false },
      { seq: 5, timestamp: 9, edges: 1, slot: 1 },
    );
    const stamped = stampInputSlot(original, 2);
    expect(decodeInput(decodeMessage(original)).slot).toBe(1);
    const record = decodeInput(decodeMessage(stamped));
    expect(record.slot).toBe(2);
    expect(record).toMatchObject({ aimX: 100, aimY: 200, trigger: true, edges: 1 });
    expect(stamped.buffer).not.toBe(original.buffer);
  });

  it('quantizes aim and computes button edges', () => {
    expect(quantizeAim(0)).toBe(0);
    expect(quantizeAim(1)).toBe(AIM_MAX);
    expect(quantizeAim(0.5)).toBe(Math.round(AIM_MAX / 2));
    expect(quantizeAim(-3)).toBe(0);
    expect(quantizeAim(7)).toBe(AIM_MAX);
    expect(quantizeAim(Number.NaN)).toBe(AIM_MAX >> 1);
    expect(aimToNormalized(AIM_MAX)).toBe(1);
    expect(
      buttonEdges(
        { trigger: false, reload: true, start: false },
        { trigger: true, reload: true, start: true },
      ),
    ).toBe(0b101);
  });
});
