/**
 * Keeps THOTD's main-menu hand on the pointer.
 *
 * The menu hand is not placed from the Windows cursor: the game integrates the DirectInput
 * relative-mouse deltas it drains into its own (x, y), clamped to the 640x480 picture, and starts
 * that counter at (5, 5) whenever a menu opens. berrry's cursor is absolute, so the two agree only
 * if the pointer happened to be at (5, 5) when the menu appeared. Arriving from the title screen
 * with the pointer anywhere else leaves a constant offset (the hand drifts away from the target
 * the Activity draws for P1) until something clamps the hand at an edge. Gameplay is unaffected:
 * it aims through gamebios' absolute gun.
 *
 * This class reads the hand counter out of guest memory and feeds the missing difference back as
 * one more relative delta, exactly like a real mouse move would, so the game's own clamping and
 * its second copy of the position stay consistent. The addresses belong to the one THOTD.EXE that
 * load() verifies by hash.
 *
 * The game drains the relative queue asynchronously, so at any instant the hand lags the cursor by
 * the deltas still sitting in that queue. Those are the pointer's own movement, not an offset: the
 * error is therefore measured against where the hand WILL be once the queue (real moves and our own
 * earlier corrections alike) has been integrated, using the game's clamp. A correction is queued
 * only when that projected error is real, so it can neither double a pending move nor chase one.
 */

/** Guest virtual addresses in THOTD.EXE (image base 0x400000). */
export const HAND_X_VA = 0xd5a970;
export const HAND_Y_VA = 0xd5a974;
/** Player-1 mode word: 5 while a stage is being played, 9 on the title screen and in the menus. */
export const PLAY_STATE_VA = 0xd9f05c;
export const PLAYING_STATE = 5;

const WIDTH = 640;
const HEIGHT = 480;
/** The game's own clamp for the hand counter (two short of the cursor's 639 x 479). */
const HAND_MAX_X = WIDTH - 3;
const HAND_MAX_Y = HEIGHT - 3;
/** The hand clamps short of the cursor's own range, so tiny gaps are not a mismatch. */
const SETTLED_PX = 3;
/**
 * The same projected error must be seen on two ticks at least this far apart before it is trusted.
 * A record the game has taken off the queue but not yet added to its counter shows up as a transient
 * error of exactly that record; it is gone within the game's next frames, whereas a real offset is
 * permanent, so a few frames of agreement separate the two.
 */
const CONFIRM_MS = 48;
/** How long a queued correction may take to show up in the hand before it counts as ignored. */
const CONSUME_WAIT_MS = 300;
/** Corrections that moved nothing before we conclude the game is not reading the mouse right now. */
const MAX_UNCONSUMED = 3;
const UNCONSUMED_RETRY_MS = 2000;

/** Relative motion queued for the game but not yet drained into its counter, oldest first. */
export interface PendingMotion {
  x: number[];
  y: number[];
}

/** What the adapter needs from the berrry page; each call is cheap and side-effect free except `queue`. */
export interface MenuHandHost {
  /** Guest RAM, indexed by guest virtual address. */
  readInt32(va: number): number | null;
  /** The renderer's absolute cursor in picture pixels (what the game's cursor should equal). */
  cursor(): { x: number; y: number } | null;
  /** The relative DirectInput motion the game has not drained yet; null if it cannot be read consistently. */
  pending(): PendingMotion | null;
  /** Queue one relative DirectInput motion, as a physical mouse move of (dx, dy) would. */
  queue(dx: number, dy: number): void;
}

/** Where a clamped counter ends up after integrating `deltas` in order. */
function project(start: number, deltas: number[], max: number): number {
  let value = start;
  for (const delta of deltas) value = Math.min(max, Math.max(0, value + delta));
  return value;
}

export class MenuHandSync {
  private lastAttemptAt = -Infinity;
  private lastInjected: { handX: number; handY: number } | null = null;
  private unconsumed = 0;
  private lastPlayState: number | null = null;
  /** True once a non-(0,0) hand has been seen in this menu session, so (0,0) is a real position. */
  private menuSeen = false;
  private lastError: { dx: number; dy: number; at: number } | null = null;

  constructor(private readonly host: MenuHandHost) {}

  reset(): void {
    this.lastAttemptAt = -Infinity;
    this.lastInjected = null;
    this.unconsumed = 0;
    this.lastPlayState = null;
    this.menuSeen = false;
    this.lastError = null;
  }

  /** Call once per animation frame. Returns true when it queued a correction. */
  tick(now: number): boolean {
    const state = this.host.readInt32(PLAY_STATE_VA);
    if (state === null) return false;
    if (state !== this.lastPlayState) {
      this.lastPlayState = state;
      this.unconsumed = 0;
      this.lastInjected = null;
      this.menuSeen = false;
      this.lastError = null;
    }
    // Gameplay aims through the gun; the hand counter is frozen there and nothing reads our deltas.
    if (state === PLAYING_STATE) return false;

    const handX = this.host.readInt32(HAND_X_VA);
    const handY = this.host.readInt32(HAND_Y_VA);
    const cursor = this.host.cursor();
    const pending = this.host.pending();
    if (handX === null || handY === null || !cursor || !pending) {
      this.lastError = null;
      return false;
    }
    // Outside the picture it is not the menu hand.
    if (handX < 0 || handY < 0 || handX > WIDTH || handY > HEIGHT) {
      this.lastError = null;
      return false;
    }
    // (0, 0) is the not-yet-initialised title screen, but once a menu hand has been seen it is just
    // the corner the hand can legitimately be clamped into.
    if (handX === 0 && handY === 0 && !this.menuSeen) return false;
    this.menuSeen = true;

    if (this.lastInjected && (handX !== this.lastInjected.handX || handY !== this.lastInjected.handY)) {
      this.unconsumed = 0;
      this.lastInjected = null;
    }

    const dx = cursor.x - project(handX, pending.x, HAND_MAX_X);
    const dy = cursor.y - project(handY, pending.y, HAND_MAX_Y);
    if (Math.abs(dx) <= SETTLED_PX && Math.abs(dy) <= SETTLED_PX) {
      this.lastError = null;
      return false;
    }

    // The game can have taken a record off the queue without having added it to the counter yet, which
    // shows up as a one-off error. A real offset persists, so wait for the same error twice.
    const seen = this.lastError;
    if (!seen || seen.dx !== dx || seen.dy !== dy) {
      this.lastError = { dx, dy, at: now };
      return false;
    }
    if (now - seen.at < CONFIRM_MS) return false;

    // Our own correction is in flight until the hand moves; do not stack another on top of it.
    if (this.lastInjected && now - this.lastAttemptAt < CONSUME_WAIT_MS) return false;
    if (this.unconsumed >= MAX_UNCONSUMED) {
      if (now - this.lastAttemptAt < UNCONSUMED_RETRY_MS) return false;
      this.unconsumed = 0;
    }

    this.lastAttemptAt = now;
    this.lastInjected = { handX, handY };
    this.lastError = null;
    this.unconsumed++;
    this.host.queue(dx, dy);
    return true;
  }
}
