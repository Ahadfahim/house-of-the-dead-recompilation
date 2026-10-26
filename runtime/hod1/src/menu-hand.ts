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
 * The game takes the pointer's relative motion from berrry's GetDeviceState accumulators at its own
 * pace and adds it to the hand a frame or so later, so at any instant the hand trails the cursor by
 * motion that is still on its way (measured on the real game: 20-55 ms from the accumulator being
 * emptied to the hand moving). Mistaking that trail for an offset and "correcting" it applies the
 * pointer's own movement a second time: a fast move overshoots and clamps into the corner. So an
 * error is only acted on once the pointer, the accumulators and the hand have all been unchanged for
 * QUIET_MS, i.e. once everything in flight has been integrated and what is left is a real offset.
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
 * Pointer, accumulators and hand must all have been unchanged this long before an error counts. It
 * has to exceed the game's accumulator-to-hand latency (20-55 ms measured), not a pointer idle time.
 */
const QUIET_MS = 100;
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
  /** Relative motion queued for the game that it has not taken yet; null if it cannot be read. */
  pending(): { x: number; y: number } | null;
  /** Queue one relative DirectInput motion, as a physical mouse move of (dx, dy) would. */
  queue(dx: number, dy: number): void;
}

export class MenuHandSync {
  private lastAttemptAt = -Infinity;
  private lastInjected: { handX: number; handY: number } | null = null;
  private unconsumed = 0;
  private lastPlayState: number | null = null;
  /** True once a non-(0,0) hand has been seen in this menu session, so (0,0) is a real position. */
  private menuSeen = false;
  private last: { handX: number; handY: number; cursorX: number; cursorY: number } | null = null;
  private changedAt = -Infinity;

  constructor(private readonly host: MenuHandHost) {}

  reset(): void {
    this.lastAttemptAt = -Infinity;
    this.lastInjected = null;
    this.unconsumed = 0;
    this.lastPlayState = null;
    this.menuSeen = false;
    this.last = null;
    this.changedAt = -Infinity;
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
      this.last = null;
    }
    // Gameplay aims through the gun; the hand counter is frozen there and nothing reads our deltas.
    if (state === PLAYING_STATE) return false;

    const handX = this.host.readInt32(HAND_X_VA);
    const handY = this.host.readInt32(HAND_Y_VA);
    const cursor = this.host.cursor();
    const pending = this.host.pending();
    if (handX === null || handY === null || !cursor || !pending) {
      this.last = null;
      return false;
    }
    // Outside the picture it is not the menu hand.
    if (handX < 0 || handY < 0 || handX > WIDTH || handY > HEIGHT) {
      this.last = null;
      return false;
    }
    // (0, 0) is the not-yet-initialised title screen, but once a menu hand has been seen it is just
    // the corner the hand can legitimately be clamped into.
    if (handX === 0 && handY === 0 && !this.menuSeen) {
      this.last = null;
      return false;
    }
    this.menuSeen = true;

    // Anything moving (pointer, queued motion, hand) restarts the quiet period.
    const last = this.last;
    if (
      !last || pending.x !== 0 || pending.y !== 0 ||
      last.handX !== handX || last.handY !== handY || last.cursorX !== cursor.x || last.cursorY !== cursor.y
    ) {
      this.changedAt = now;
    }
    this.last = { handX, handY, cursorX: cursor.x, cursorY: cursor.y };

    if (this.lastInjected && (handX !== this.lastInjected.handX || handY !== this.lastInjected.handY)) {
      this.unconsumed = 0;
      this.lastInjected = null;
    }
    if (now - this.changedAt < QUIET_MS) return false;

    const dx = cursor.x - handX;
    const dy = cursor.y - handY;
    if (Math.abs(dx) <= SETTLED_PX && Math.abs(dy) <= SETTLED_PX) return false;

    // Our own correction is in flight until the hand moves; do not stack another on top of it.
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
