import { describe, expect, it } from 'vitest';
import { Room, RoomFullError, RoomManager, type MemberInfo } from '../src/room';

const user = (id: string, hasRuntime = false): MemberInfo => ({
  userId: id,
  name: id.toUpperCase(),
  avatar: null,
  hasRuntime,
});

function summary(room: Room): string[] {
  return room.list().map((m) => `${m.userId}:${m.role}:${m.slot}`);
}

describe('slot assignment', () => {
  it('makes the first runtime holder host (slot 1), the first guest slot 2, the rest spectators', () => {
    const room = new Room('r');
    const a = room.join(user('a', true));
    const b = room.join(user('b'));
    const c = room.join(user('c'));
    const d = room.join(user('d', true));
    expect(a.hostChanged).toBe(true);
    expect(b.hostChanged).toBe(false);
    expect(summary(room)).toEqual(['a:host:1', 'b:guest:2', 'c:spectator:0', 'd:spectator:0']);
    expect(room.hostUserId).toBe('a');
    expect(room.roster().members.map((m) => m.slot)).toEqual([1, 2, 0, 0]);
    expect(c.member.slot).toBe(0);
    expect(d.member.hasRuntime).toBe(true);
  });

  it('does not make a client without a runtime host; the first runtime holder to arrive is', () => {
    const room = new Room('r');
    room.join(user('guest1'));
    expect(room.host).toBeNull();
    expect(summary(room)).toEqual(['guest1:guest:2']);
    const result = room.join(user('runtime', true));
    expect(result.hostChanged).toBe(true);
    expect(summary(room)).toEqual(['guest1:guest:2', 'runtime:host:1']);
  });

  it('only ever has two player slots', () => {
    const room = new Room('r');
    for (const id of ['a', 'b', 'c', 'd', 'e']) room.join(user(id, true));
    const slots = room.list().map((m) => m.slot).filter((s) => s !== 0);
    expect(slots.sort()).toEqual([1, 2]);
  });
});

describe('host re-election', () => {
  it('elects the earliest-joined remaining runtime holder when the host leaves', () => {
    const room = new Room('r');
    const a = room.join(user('a', true)).member;
    room.join(user('b'));
    room.join(user('c', true));
    room.join(user('d', true));
    const left = room.leave(a.id);
    expect(left.hostChanged).toBe(true);
    expect(room.hostUserId).toBe('c');
    // b keeps slot 2, c becomes host, d stays spectator.
    expect(summary(room)).toEqual(['b:guest:2', 'c:host:1', 'd:spectator:0']);
  });

  it('hands slot 2 to the next member when the sitting guest becomes host', () => {
    const room = new Room('r');
    const a = room.join(user('a', true)).member;
    room.join(user('b', true)); // guest in slot 2, runtime-capable
    room.join(user('c'));
    room.leave(a.id);
    expect(summary(room)).toEqual(['b:host:1', 'c:guest:2']);
  });

  it('leaves the room without a host when nobody else has a runtime, and elects one later', () => {
    const room = new Room('r');
    const a = room.join(user('a', true)).member;
    room.join(user('b'));
    const left = room.leave(a.id);
    expect(left.hostChanged).toBe(true);
    expect(room.host).toBeNull();
    expect(room.roster().hostUserId).toBeNull();
    expect(summary(room)).toEqual(['b:guest:2']);
    const joined = room.join(user('c', true));
    expect(joined.hostChanged).toBe(true);
    expect(summary(room)).toEqual(['b:guest:2', 'c:host:1']);
  });

  it('promotes the first spectator into slot 2 when the guest leaves, without changing the host', () => {
    const room = new Room('r');
    room.join(user('a', true));
    const b = room.join(user('b')).member;
    room.join(user('c'));
    room.join(user('d'));
    const left = room.leave(b.id);
    expect(left.hostChanged).toBe(false);
    expect(summary(room)).toEqual(['a:host:1', 'c:guest:2', 'd:spectator:0']);
  });

  it('keeps the existing host when new runtime holders join', () => {
    const room = new Room('r');
    room.join(user('a', true));
    room.join(user('b', true));
    room.join(user('c', true));
    expect(room.hostUserId).toBe('a');
  });

  it('ignores leave for unknown members', () => {
    const room = new Room('r');
    room.join(user('a', true));
    expect(room.leave(999)).toEqual({ member: null, hostChanged: false });
    expect(room.size).toBe(1);
  });
});

describe('duplicate users and capacity', () => {
  it('replaces an earlier connection of the same user (newer connection wins)', () => {
    const room = new Room('r');
    const first = room.join(user('a')).member;
    room.join(user('b', true));
    const second = room.join(user('a'));
    expect(second.replaced?.id).toBe(first.id);
    expect(room.size).toBe(2);
    expect(room.list().filter((m) => m.userId === 'a')).toHaveLength(1);
  });

  it('keeps the host seat when the host reconnects, but flags the stream source as changed', () => {
    const room = new Room('r');
    room.join(user('a', true));
    room.join(user('b', true));
    const again = room.join(user('a', true));
    expect(again.replaced).not.toBeNull();
    // A new connection is a new runtime process: viewers must resync.
    expect(again.hostChanged).toBe(true);
    expect(room.hostUserId).toBe('a');
    expect(again.member).toMatchObject({ role: 'host', slot: 1 });
    expect(room.list().find((m) => m.userId === 'b')).toMatchObject({ role: 'guest', slot: 2 });
  });

  it('keeps slot 2 when the guest reconnects instead of promoting a spectator', () => {
    const room = new Room('r');
    room.join(user('host', true));
    room.join(user('guest'));
    room.join(user('spec'));
    const again = room.join(user('guest'));
    expect(again.hostChanged).toBe(false);
    expect(again.member).toMatchObject({ role: 'guest', slot: 2 });
    expect(room.list().find((m) => m.userId === 'spec')).toMatchObject({ role: 'spectator', slot: 0 });
    expect(room.list().map((m) => m.userId)).toEqual(['host', 'guest', 'spec']);
  });

  it('keeps a spectator a spectator and its join order when it reconnects', () => {
    const room = new Room('r');
    room.join(user('host', true));
    room.join(user('guest'));
    room.join(user('spec'));
    room.join(user('spec'));
    expect(room.list().find((m) => m.userId === 'spec')).toMatchObject({ role: 'spectator', slot: 0 });
    room.leave(room.list().find((m) => m.userId === 'guest')!.id);
    expect(room.list().find((m) => m.userId === 'spec')).toMatchObject({ role: 'guest', slot: 2 });
  });

  it('does not let a host that reconnects without a runtime keep the host role', () => {
    const room = new Room('r');
    room.join(user('a', true));
    room.join(user('b', true));
    const again = room.join(user('a', false));
    expect(again.member.role).not.toBe('host');
    expect(room.hostUserId).toBe('b');
  });

  it('refuses members beyond the room limit but still lets a user replace itself', () => {
    const room = new Room('r', 2);
    room.join(user('a', true));
    room.join(user('b'));
    expect(() => room.join(user('c'))).toThrowError(RoomFullError);
    expect(() => room.join(user('b'))).not.toThrow();
    expect(room.size).toBe(2);
  });
});

describe('RoomManager', () => {
  it('keys rooms by instance ID, enforces a room limit and cleans up empty rooms', () => {
    const rooms = new RoomManager(2, 10);
    const r1 = rooms.getOrCreate('i1');
    expect(rooms.getOrCreate('i1')).toBe(r1);
    expect(rooms.getOrCreate('i2')).not.toBe(r1);
    expect(rooms.getOrCreate('i3')).toBeNull();
    const m = r1!.join(user('a')).member;
    expect(rooms.cleanup('i1')).toBe(false);
    r1!.leave(m.id);
    expect(rooms.cleanup('i1')).toBe(true);
    expect(rooms.get('i1')).toBeUndefined();
    expect(rooms.getOrCreate('i3')).not.toBeNull();
  });
});
