/** JSON payload shapes and their runtime guards. */

export type Role = 'host' | 'guest' | 'spectator';
/** 1 and 2 are the two player slots; 0 means spectator / no slot. */
export type Slot = 0 | 1 | 2;

export const PLAYER_SLOTS = 2;

/** Application WebSocket close codes (4000-4999 is the private-use range). */
export const CloseCode = {
  /** Malformed frame, bad hello, or unsupported protocol version. */
  BadMessage: 4400,
  /** No hello within the timeout after connect. */
  HelloTimeout: 4408,
  /** The same Discord user connected again; the newer connection wins. */
  Replaced: 4409,
  /** Client could not keep up with the stream (send buffer above the hard limit). */
  TooSlow: 4413,
  /** Room has reached its member limit. */
  RoomFull: 4423,
  /** Server is at its room limit. */
  ServerBusy: 4503,
} as const;

export interface HelloPayload {
  protocol: number;
  /** True when this client has a game runtime loaded and could host. */
  hasRuntime: boolean;
  /** Human readable runtime name shown in the roster, e.g. the fixture label. */
  runtimeLabel?: string;
}

export interface RolePayload {
  role: Role;
  slot: Slot;
  userId: string;
  hostUserId: string | null;
}

export interface RosterMember {
  userId: string;
  name: string;
  avatar: string | null;
  role: Role;
  slot: Slot;
  hasRuntime: boolean;
  runtimeLabel?: string;
}

export interface RosterPayload {
  members: RosterMember[];
  hostUserId: string | null;
}

export interface VideoConfigPayload {
  /** WebCodecs codec string, e.g. avc1.42001f or vp8. */
  codec: string;
  width: number;
  height: number;
  frameRate: number;
}

export interface AudioConfigPayload {
  codec: 'opus';
  sampleRate: number;
  channels: number;
}

export interface ErrorPayload {
  code: string;
  message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isHelloPayload(v: unknown): v is HelloPayload {
  return (
    isRecord(v) &&
    typeof v.protocol === 'number' &&
    typeof v.hasRuntime === 'boolean' &&
    (v.runtimeLabel === undefined || typeof v.runtimeLabel === 'string')
  );
}

function isRole(v: unknown): v is Role {
  return v === 'host' || v === 'guest' || v === 'spectator';
}

function isSlot(v: unknown): v is Slot {
  return v === 0 || v === 1 || v === 2;
}

export function isRolePayload(v: unknown): v is RolePayload {
  return (
    isRecord(v) &&
    isRole(v.role) &&
    isSlot(v.slot) &&
    typeof v.userId === 'string' &&
    (v.hostUserId === null || typeof v.hostUserId === 'string')
  );
}

export function isRosterPayload(v: unknown): v is RosterPayload {
  if (!isRecord(v) || !Array.isArray(v.members)) return false;
  if (!(v.hostUserId === null || typeof v.hostUserId === 'string')) return false;
  return v.members.every(
    (m) =>
      isRecord(m) &&
      typeof m.userId === 'string' &&
      typeof m.name === 'string' &&
      (m.avatar === null || typeof m.avatar === 'string') &&
      isRole(m.role) &&
      isSlot(m.slot) &&
      typeof m.hasRuntime === 'boolean',
  );
}

export function isVideoConfigPayload(v: unknown): v is VideoConfigPayload {
  return (
    isRecord(v) &&
    typeof v.codec === 'string' &&
    typeof v.width === 'number' &&
    typeof v.height === 'number' &&
    typeof v.frameRate === 'number' &&
    v.width > 0 &&
    v.height > 0
  );
}

export function isAudioConfigPayload(v: unknown): v is AudioConfigPayload {
  return (
    isRecord(v) &&
    v.codec === 'opus' &&
    typeof v.sampleRate === 'number' &&
    typeof v.channels === 'number' &&
    v.channels >= 1 &&
    v.channels <= 2
  );
}

export function isErrorPayload(v: unknown): v is ErrorPayload {
  return isRecord(v) && typeof v.code === 'string' && typeof v.message === 'string';
}
