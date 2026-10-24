import type { Role, RosterMember, RosterPayload, Slot } from '@hod1/shared';

/**
 * Pure room membership, slot and host-election logic. It knows nothing about
 * sockets; the WebSocket hub maps member IDs to connections.
 *
 * Rules:
 *  - The host is the earliest-joined member that declared a runtime. The host
 *    keeps the role until it leaves, then the earliest-joined remaining member
 *    with a runtime is elected (re-election).
 *  - Slot 1 belongs to the host. Slot 2 belongs to the first guest: the
 *    earliest-joined member that is not the host. A sitting guest keeps slot 2
 *    until it leaves or becomes host.
 *  - Everyone else is a spectator (slot 0).
 *  - One connection per Discord user: a second connection from the same user
 *    replaces the first (handles reconnects and duplicate tabs) and keeps the
 *    old connection's role, slot and join-order position.
 */

export interface MemberInfo {
  userId: string;
  name: string;
  avatar: string | null;
  hasRuntime: boolean;
  runtimeLabel?: string;
}

export interface Member extends MemberInfo {
  /** Connection-unique ID, assigned by the room, increasing in join order. */
  id: number;
  role: Role;
  slot: Slot;
}

export class RoomFullError extends Error {
  constructor() {
    super('room is full');
    this.name = 'RoomFullError';
  }
}

export interface JoinResult {
  member: Member;
  /** The earlier connection of the same user, if this join replaced one. */
  replaced: Member | null;
  hostChanged: boolean;
}

export interface LeaveResult {
  member: Member | null;
  hostChanged: boolean;
}

export class Room {
  readonly instanceId: string;
  private readonly members = new Map<number, Member>();
  private hostId: number | null = null;
  private guestId: number | null = null;
  private nextId = 1;

  constructor(
    instanceId: string,
    private readonly maxMembers = 50,
  ) {
    this.instanceId = instanceId;
  }

  get size(): number {
    return this.members.size;
  }

  get host(): Member | null {
    return this.hostId === null ? null : (this.members.get(this.hostId) ?? null);
  }

  get hostUserId(): string | null {
    return this.host?.userId ?? null;
  }

  get(id: number): Member | undefined {
    return this.members.get(id);
  }

  list(): Member[] {
    return [...this.members.values()];
  }

  join(info: MemberInfo): JoinResult {
    let replaced: Member | null = null;
    for (const existing of this.members.values()) {
      if (existing.userId === info.userId) {
        replaced = existing;
        break;
      }
    }
    if (replaced === null && this.members.size >= this.maxMembers) throw new RoomFullError();

    const previousHost = this.hostId;
    const member: Member = { ...info, id: this.nextId++, role: 'spectator', slot: 0 };
    if (replaced === null) {
      this.members.set(member.id, member);
    } else {
      // The new connection inherits the old one's seat and join-order position,
      // so a reconnect or duplicate tab never demotes a player or promotes a spectator.
      const wasHost = this.hostId === replaced.id;
      const wasGuest = this.guestId === replaced.id;
      const ordered = [...this.members.values()].map((m) => (m.id === replaced.id ? member : m));
      this.members.clear();
      for (const m of ordered) this.members.set(m.id, m);
      // A host that reconnects without a runtime cannot keep the host role.
      if (wasHost) this.hostId = member.hasRuntime ? member.id : null;
      if (wasGuest) this.guestId = member.id;
    }
    this.reassign();
    return { member, replaced, hostChanged: previousHost !== this.hostId };
  }

  leave(id: number): LeaveResult {
    const member = this.members.get(id) ?? null;
    if (member === null) return { member: null, hostChanged: false };
    const previousHost = this.hostId;
    this.remove(id);
    this.reassign();
    return { member, hostChanged: previousHost !== this.hostId };
  }

  roster(): RosterPayload {
    const members: RosterMember[] = this.list().map((m) => ({
      userId: m.userId,
      name: m.name,
      avatar: m.avatar,
      role: m.role,
      slot: m.slot,
      hasRuntime: m.hasRuntime,
      ...(m.runtimeLabel !== undefined ? { runtimeLabel: m.runtimeLabel } : {}),
    }));
    return { members, hostUserId: this.hostUserId };
  }

  private remove(id: number): void {
    this.members.delete(id);
    if (this.hostId === id) this.hostId = null;
    if (this.guestId === id) this.guestId = null;
  }

  private reassign(): void {
    // Map iteration order is insertion order, which is join order.
    if (this.hostId === null) {
      for (const m of this.members.values()) {
        if (m.hasRuntime) {
          this.hostId = m.id;
          break;
        }
      }
    }
    if (this.guestId !== null && this.guestId === this.hostId) this.guestId = null;
    if (this.guestId === null) {
      for (const m of this.members.values()) {
        if (m.id !== this.hostId) {
          this.guestId = m.id;
          break;
        }
      }
    }
    for (const m of this.members.values()) {
      if (m.id === this.hostId) {
        m.role = 'host';
        m.slot = 1;
      } else if (m.id === this.guestId) {
        m.role = 'guest';
        m.slot = 2;
      } else {
        m.role = 'spectator';
        m.slot = 0;
      }
    }
  }
}

export class RoomManager {
  private readonly rooms = new Map<string, Room>();

  constructor(
    private readonly maxRooms = 200,
    private readonly maxMembers = 50,
  ) {}

  get size(): number {
    return this.rooms.size;
  }

  get(instanceId: string): Room | undefined {
    return this.rooms.get(instanceId);
  }

  /** Returns null when the server is at its room limit. */
  getOrCreate(instanceId: string): Room | null {
    let room = this.rooms.get(instanceId);
    if (room === undefined) {
      if (this.rooms.size >= this.maxRooms) return null;
      room = new Room(instanceId, this.maxMembers);
      this.rooms.set(instanceId, room);
    }
    return room;
  }

  /** Delete the room if nobody is left in it. */
  cleanup(instanceId: string): boolean {
    const room = this.rooms.get(instanceId);
    if (room !== undefined && room.size === 0) {
      this.rooms.delete(instanceId);
      return true;
    }
    return false;
  }
}
