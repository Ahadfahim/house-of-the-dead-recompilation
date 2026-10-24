import { describe, expect, it } from 'vitest';
import { decodeInput, decodeMessage, encodeInput, stampInputSlot } from '@hod1/shared';

// Lives in the server tests because only the server has Node's Buffer type available;
// the ws library hands the hub a Buffer, and Buffer#slice() returns a view, not a copy.
describe('stampInputSlot with a Node Buffer (the type ws delivers)', () => {
  it('copies instead of mutating the received frame', () => {
    const original = Buffer.from(
      encodeInput({ aimX: 1, aimY: 2, trigger: false, reload: false, start: false }, { seq: 1, timestamp: 1, edges: 0, slot: 1 }),
    );
    const before = Buffer.from(original);
    const stamped = stampInputSlot(original, 2);
    expect(original.equals(before)).toBe(true);
    expect(decodeInput(decodeMessage(original)).slot).toBe(1);
    expect(decodeInput(decodeMessage(stamped)).slot).toBe(2);
    expect(Buffer.isBuffer(stamped)).toBe(false); // plain Uint8Array, not a view of the input
    expect(stamped.buffer).not.toBe(original.buffer);
  });
});
