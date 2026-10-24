import { encodeMessage, MessageType, ProtocolError, HEADER_SIZE, type Message } from './protocol';

/** Aim is a 16-bit fixed-point fraction of the game viewport: 0 = left/top, 65535 = right/bottom. */
export const AIM_MAX = 0xffff;

export interface PlayerInput {
  aimX: number;
  aimY: number;
  trigger: boolean;
  reload: boolean;
  start: boolean;
}

export const NEUTRAL_INPUT: Readonly<PlayerInput> = Object.freeze({
  aimX: AIM_MAX >> 1,
  aimY: AIM_MAX >> 1,
  trigger: false,
  reload: false,
  start: false,
});

export const BUTTON_TRIGGER = 0x01;
export const BUTTON_RELOAD = 0x02;
export const BUTTON_START = 0x04;

/** Bytes of an Input payload: slot u8, buttons u8, edges u8, aimX u16, aimY u16. */
export const INPUT_PAYLOAD_SIZE = 7;
/** Offset of the slot byte inside a complete Input frame (header included). */
export const INPUT_SLOT_FRAME_OFFSET = HEADER_SIZE;

type Buttons = Pick<PlayerInput, 'trigger' | 'reload' | 'start'>;

/** Clamp to [0, 1] and quantize to the 16-bit fixed-point aim range. */
export function quantizeAim(normalized: number): number {
  if (!Number.isFinite(normalized)) return AIM_MAX >> 1;
  const clamped = normalized < 0 ? 0 : normalized > 1 ? 1 : normalized;
  return Math.round(clamped * AIM_MAX);
}

export function aimToNormalized(aim: number): number {
  return Math.min(AIM_MAX, Math.max(0, aim)) / AIM_MAX;
}

export function buttonBits(input: Buttons): number {
  return (
    (input.trigger ? BUTTON_TRIGGER : 0) | (input.reload ? BUTTON_RELOAD : 0) | (input.start ? BUTTON_START : 0)
  );
}

/** Bitmask of buttons whose state differs between two input snapshots. */
export function buttonEdges(prev: Buttons, next: Buttons): number {
  return buttonBits(prev) ^ buttonBits(next);
}

export interface InputRecord extends PlayerInput {
  /** 0 when sent by a client; the server overwrites it with the authoritative slot. */
  slot: number;
  /** Buttons that changed state since the sender's previous Input message. */
  edges: number;
}

export function encodeInput(
  input: PlayerInput,
  meta: { seq: number; timestamp: number; edges: number; slot?: number },
): Uint8Array {
  const payload = new Uint8Array(INPUT_PAYLOAD_SIZE);
  const view = new DataView(payload.buffer);
  view.setUint8(0, (meta.slot ?? 0) & 0xff);
  view.setUint8(1, buttonBits(input));
  view.setUint8(2, meta.edges & 0xff);
  view.setUint16(3, Math.min(AIM_MAX, Math.max(0, Math.round(input.aimX))));
  view.setUint16(5, Math.min(AIM_MAX, Math.max(0, Math.round(input.aimY))));
  return encodeMessage({ type: MessageType.Input, seq: meta.seq, timestamp: meta.timestamp, payload });
}

export function decodeInput(message: Message): InputRecord {
  if (message.type !== MessageType.Input) {
    throw new ProtocolError('bad_payload', 'not an input message');
  }
  if (message.payload.byteLength !== INPUT_PAYLOAD_SIZE) {
    throw new ProtocolError('bad_payload', `input payload must be ${INPUT_PAYLOAD_SIZE} bytes`);
  }
  const p = message.payload;
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const buttons = view.getUint8(1);
  return {
    slot: view.getUint8(0),
    trigger: (buttons & BUTTON_TRIGGER) !== 0,
    reload: (buttons & BUTTON_RELOAD) !== 0,
    start: (buttons & BUTTON_START) !== 0,
    edges: view.getUint8(2),
    aimX: view.getUint16(3),
    aimY: view.getUint16(5),
  };
}

/**
 * Return a copy of a complete Input frame whose slot byte is `slot`.
 * The server uses this so a client can never choose its own slot.
 */
export function stampInputSlot(frame: Uint8Array, slot: number): Uint8Array {
  // new Uint8Array(typedArray) always copies; Buffer#slice would return a view of the received frame.
  const out = new Uint8Array(frame);
  out[INPUT_SLOT_FRAME_OFFSET] = slot & 0xff;
  return out;
}
