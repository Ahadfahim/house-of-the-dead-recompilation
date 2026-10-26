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
 */

/** Guest virtual addresses in THOTD.EXE (image base 0x400000). */
export const HAND_X_VA = 0xd5a970;
export const HAND_Y_VA = 0xd5a974;
/** Player-1 mode word: 5 while a stage is being played, 9 on the title screen and in the menus. */
export const PLAY_STATE_VA = 0xd9f05c;
export const PLAYING_STATE = 5;
const IMAGE_BASE = 0x400000;

const WIDTH = 640;
const HEIGHT = 480;
/** The hand clamps one pixel-pair short of the cursor's own range, so tiny gaps are not a mismatch. */
const SETTLED_PX = 3;
/** While the pointer is moving the hand legitimately trails by a few events; only act on a clear offset. */
const MOVING_PX = 24;
/** The pointer counts as still after this long without a new position. */
const IDLE_MS = 80;
const MIN_GAP_MS = 150;
/** How long a queued correction may take to show up in the hand before it counts as ignored. */
const CONSUME_WAIT_MS = 300;
/** Corrections that moved nothing before we conclude the game is not reading the mouse right now. */
const MAX_UNCONSUMED = 3;
const UNCONSUMED_RETRY_MS = 2000;

/** What the adapter needs from the berrry page; each call is cheap and side-effect free except `queue`. */
export interface MenuHandHost {
  /** Guest RAM, indexed by guest virtual address. */
  readInt32(va: number): number | null;
  /** The renderer's absolute cursor in picture pixels (what the game's cursor should equal). */
  cursor(): { x: number; y: number } | null;
  /** Queue one relative DirectInput motion, as a physical mouse move of (dx, dy) would. */
  queue(dx: number, dy: number): void;
}

export class MenuHandSync {
  private lastMoveAt = -Infinity;
  private lastAttemptAt = -Infinity;
  private lastInjected: { handX: number; handY: number } | null = null;
  private unconsumed = 0;
  private lastPlayState: number | null = null;

  constructor(private readonly host: MenuHandHost) {}

  /** The pointer target changed (call from setInput when the P1 aim differs from last time). */
  noteMove(now: number): void {
    this.lastMoveAt = now;
  }

  reset(): void {
    this.lastMoveAt = -Infinity;
    this.lastAttemptAt = -Infinity;
    this.lastInjected = null;
    this.unconsumed = 0;
    this.lastPlayState = null;
  }

  /** Call once per animation frame. Returns true when it queued a correction. */
  tick(now: number): boolean {
    const state = this.host.readInt32(PLAY_STATE_VA);
    if (state === null) return false;
    if (state !== this.lastPlayState) {
      this.lastPlayState = state;
      this.unconsumed = 0;
      this.lastInjected = null;
    }
    // Gameplay aims through the gun; the hand counter is frozen there and nothing reads our deltas.
    if (state === PLAYING_STATE) return false;

    const handX = this.host.readInt32(HAND_X_VA);
    const handY = this.host.readInt32(HAND_Y_VA);
    const cursor = this.host.cursor();
    if (handX === null || handY === null || !cursor) return false;
    // Outside the picture it is not the menu hand; (0, 0) is the not-yet-initialised title screen.
    if (handX < 0 || handY < 0 || handX > WIDTH || handY > HEIGHT) return false;
    if (handX === 0 && handY === 0) return false;

    if (this.lastInjected && (handX !== this.lastInjected.handX || handY !== this.lastInjected.handY)) {
      this.unconsumed = 0;
      this.lastInjected = null;
    }

    const dx = cursor.x - handX;
    const dy = cursor.y - handY;
    const moving = now - this.lastMoveAt < IDLE_MS;
    const limit = moving ? MOVING_PX : SETTLED_PX;
    if (Math.abs(dx) <= limit && Math.abs(dy) <= limit) return false;

    if (now - this.lastAttemptAt < MIN_GAP_MS) return false;
    // A correction is in flight until the hand moves; repeating it before then would overshoot.
    if (this.lastInjected && now - this.lastAttemptAt < CONSUME_WAIT_MS) return false;
    if (this.unconsumed >= MAX_UNCONSUMED) {
      if (now - this.lastAttemptAt < UNCONSUMED_RETRY_MS) return false;
      this.unconsumed = 0;
    }

    this.lastAttemptAt = now;
    this.lastInjected = { handX, handY };
    this.unconsumed++;
    this.host.queue(dx, dy);
    return true;
  }
}
