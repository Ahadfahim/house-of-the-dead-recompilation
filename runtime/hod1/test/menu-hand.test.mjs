import assert from 'node:assert/strict';
import test from 'node:test';
import { HAND_X_VA, HAND_Y_VA, PLAY_STATE_VA, MenuHandSync } from '../../dist/hod1/menu-hand.js';

const MAX_X = 637;
const MAX_Y = 477;
const clamp = (v, max) => Math.min(max, Math.max(0, v));

/**
 * A stand-in for the guest. A pointer move updates the absolute cursor at once and queues the same
 * relative delta; the game drains that queue `drainMs` later and integrates it into its own clamped
 * hand counter (after a further `integrateMs`, the time between taking a record off the queue and
 * adding it to the counter). Corrections queued by the sync travel through the very same queue.
 */
function fakeGame({
  hand = { x: 5, y: 5 }, cursor = { x: 320, y: 240 }, state = 9, drains = true, drainMs = 40, integrateMs = 0,
} = {}) {
  const game = {
    hand: { ...hand }, cursor: { ...cursor }, state, drains, now: 0, queueCalls: 0,
    queued: [], inFlight: [], injected: [], trace: [],
  };
  game.host = {
    readInt32(va) {
      if (va === HAND_X_VA) return game.hand.x;
      if (va === HAND_Y_VA) return game.hand.y;
      if (va === PLAY_STATE_VA) return game.state;
      throw new Error(`unexpected read ${va.toString(16)}`);
    },
    cursor: () => ({ ...game.cursor }),
    pending: () => ({ x: game.queued.map((e) => e.dx).filter(Boolean), y: game.queued.map((e) => e.dy).filter(Boolean) }),
    queue(dx, dy) {
      game.queueCalls++;
      game.injected.push({ dx, dy, at: game.now });
      game.queued.push({ dx, dy, at: game.now });
    },
  };
  // The browser path: the cursor jumps and the matching relative delta enters the queue.
  game.movePointer = (x, y) => {
    const dx = x - game.cursor.x;
    const dy = y - game.cursor.y;
    game.cursor = { x, y };
    game.queued.push({ dx, dy, at: game.now });
  };
  game.drain = () => {
    if (game.drains) {
      const ready = game.queued.filter((e) => game.now - e.at >= drainMs);
      game.queued = game.queued.filter((e) => game.now - e.at < drainMs);
      for (const e of ready) game.inFlight.push({ ...e, at: game.now });
    }
    const done = game.inFlight.filter((e) => game.now - e.at >= integrateMs);
    game.inFlight = game.inFlight.filter((e) => game.now - e.at < integrateMs);
    for (const e of done) {
      game.hand.x = clamp(game.hand.x + e.dx, MAX_X);
      game.hand.y = clamp(game.hand.y + e.dy, MAX_Y);
    }
  };
  return game;
}

/** Run the sync for `ms` of simulated 60 Hz frames, recording the hand every frame. */
function run(game, sync, ms) {
  let injected = 0;
  for (let t = 0; t < ms; t += 16) {
    game.now += 16;
    game.drain();
    if (sync.tick(game.now)) injected++;
    game.trace.push({ at: game.now, x: game.hand.x, y: game.hand.y });
  }
  return injected;
}

/** The hand must never leave the box spanned by where it started and where it should end up. */
function assertNoOvershoot(trace, from, to) {
  const lo = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y) };
  const hi = { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y) };
  for (const p of trace) {
    assert.ok(p.x >= lo.x && p.x <= hi.x && p.y >= lo.y && p.y <= hi.y,
      `hand ${p.x},${p.y} at ${p.at} ms left ${JSON.stringify(lo)}..${JSON.stringify(hi)}`);
  }
}

/** A hand that is already on the pointer, as after the menu entry has been corrected. */
function settledAt(x, y, opts = {}) {
  return fakeGame({ hand: { x, y }, cursor: { x, y }, ...opts });
}

test('menu hand starts at (5,5) while the pointer is at the centre: the hand is pulled onto the pointer', () => {
  const game = fakeGame();
  const sync = new MenuHandSync(game.host);
  run(game, sync, 600);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
  assert.equal(game.queueCalls, 1);
});

test('the hand follows the pointer all the way to the far corner instead of keeping the entry offset', () => {
  // The user's bug: slow sweep centre -> bottom-right left the hand ~300 px up-left of the pointer.
  const game = fakeGame();
  const sync = new MenuHandSync(game.host);
  for (let i = 1; i <= 60; i++) {
    game.movePointer(320 + Math.round((570 - 320) * i / 60), 240 + Math.round((398 - 240) * i / 60));
    run(game, sync, 16);
  }
  run(game, sync, 800);
  assert.ok(Math.abs(game.hand.x - game.cursor.x) <= 3, `x ${game.hand.x} vs ${game.cursor.x}`);
  assert.ok(Math.abs(game.hand.y - game.cursor.y) <= 3, `y ${game.hand.y} vs ${game.cursor.y}`);
});

test('the entry offset is corrected while the pointer is still moving, not only once it stops', () => {
  const game = fakeGame();
  const sync = new MenuHandSync(game.host);
  for (let i = 1; i <= 40; i++) {
    game.movePointer(320 + i * 4, 240 + i * 2);
    run(game, sync, 16);
  }
  assert.ok(game.queueCalls >= 1);
  // Mid-motion the hand is only the drain lag (a couple of 4 px steps) behind the pointer.
  assert.ok(Math.abs(game.hand.x - game.cursor.x) <= 40, `x ${game.hand.x} vs ${game.cursor.x}`);
  assert.ok(Math.abs(game.hand.y - game.cursor.y) <= 20, `y ${game.hand.y} vs ${game.cursor.y}`);
  run(game, sync, 400);
  assert.ok(Math.abs(game.hand.x - game.cursor.x) <= 3);
  assert.ok(Math.abs(game.hand.y - game.cursor.y) <= 3);
});

// ---- the race Native QA found in c7d8795 -------------------------------------------------------

test('a fast move on an aligned hand is not doubled: no correction, no overshoot (479,359 -> 575,383)', () => {
  // c7 measured 479,359 -> 637,407 -> 575,383: the pending physical delta was corrected a second time.
  const game = settledAt(479, 359, { drainMs: 60 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 200);
  game.trace.length = 0;
  game.movePointer(575, 383);
  const injected = run(game, sync, 600);
  assert.equal(injected, 0);
  assert.equal(game.queueCalls, 0);
  assert.deepEqual(game.hand, { x: 575, y: 383 });
  assertNoOvershoot(game.trace, { x: 479, y: 359 }, { x: 575, y: 383 });
});

test('a large jump after an outer resize does not clamp the hand into the corner (575,383 -> 223,167)', () => {
  // c7 measured 575,383 -> 0,0 and then never recovered, because (0,0) was taken for the title screen.
  const game = settledAt(575, 383, { drainMs: 60 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 200);
  game.trace.length = 0;
  game.movePointer(223, 167);
  const injected = run(game, sync, 600);
  assert.equal(injected, 0);
  assert.deepEqual(game.hand, { x: 223, y: 167 });
  assertNoOvershoot(game.trace, { x: 575, y: 383 }, { x: 223, y: 167 });
  assert.ok(game.trace.every((p) => p.x !== 0 && p.y !== 0));
});

test('the same fast moves stay clean at every plausible drain latency', () => {
  for (const drainMs of [0, 16, 40, 80, 150, 250]) {
    for (const integrateMs of [0, 16, 32]) {
      const game = settledAt(479, 359, { drainMs, integrateMs });
      const sync = new MenuHandSync(game.host);
      run(game, sync, 200);
      game.trace.length = 0;
      game.movePointer(575, 383);
      run(game, sync, 20);
      game.movePointer(223, 167);
      run(game, sync, 800);
      assert.equal(game.queueCalls, 0, `drain ${drainMs} integrate ${integrateMs}`);
      assert.deepEqual(game.hand, { x: 223, y: 167 }, `drain ${drainMs} integrate ${integrateMs}`);
      assertNoOvershoot(game.trace, { x: 223, y: 167 }, { x: 575, y: 383 });
    }
  }
});

test('a real offset behind a pending move is corrected once, by the missing amount only', () => {
  // Entry offset (-315,-235) and then a fast move: the correction covers the offset, not the move.
  const game = fakeGame({ hand: { x: 5, y: 5 }, cursor: { x: 320, y: 240 }, drainMs: 60 });
  const sync = new MenuHandSync(game.host);
  game.movePointer(575, 383);
  run(game, sync, 600);
  assert.equal(game.queueCalls, 1);
  assert.deepEqual(game.injected.map(({ dx, dy }) => ({ dx, dy })), [{ dx: 315, dy: 235 }]);
  assert.deepEqual(game.hand, { x: 575, y: 383 });
});

test('a record taken off the queue but not yet added to the counter is not mistaken for an offset', () => {
  // Torn read: pending is already empty but the hand has not moved. The error appears for a single
  // frame; a real offset would persist.
  const game = settledAt(479, 359, { drainMs: 16, integrateMs: 20 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 200);
  game.movePointer(575, 383);
  const injected = run(game, sync, 400);
  assert.equal(injected, 0);
  assert.deepEqual(game.hand, { x: 575, y: 383 });
});

test('pending moves are projected through the game clamp, not added blindly', () => {
  // A queued push past the corner followed by a pull back: the hand really ends up well short of
  // where unclamped arithmetic would put it, and that is exactly what the cursor says too.
  const game = settledAt(600, 450, { drainMs: 60 });
  const sync = new MenuHandSync(game.host);
  game.movePointer(639, 479);
  game.movePointer(500, 400);
  run(game, sync, 600);
  // The clamp loses 2 px of the first push, so the hand ends 2 px right/below the cursor: within tolerance.
  assert.ok(Math.abs(game.hand.x - 500) <= 3 && Math.abs(game.hand.y - 400) <= 3, JSON.stringify(game.hand));
  assert.equal(game.queueCalls, 0);
});

test('one correction is applied once even though the game takes a long time to drain it', () => {
  const game = fakeGame({ drainMs: 120 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 700);
  assert.equal(game.queueCalls, 1);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
});

// ---- (0,0) -------------------------------------------------------------------------------------

test('a hand clamped into the corner after the menu was seen is a real position and is corrected', () => {
  const game = fakeGame({ hand: { x: 320, y: 240 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 100);
  game.hand = { x: 0, y: 0 };
  game.cursor = { x: 223, y: 167 };
  run(game, sync, 600);
  assert.deepEqual(game.hand, { x: 223, y: 167 });
});

test('nothing is injected on the title screen, where the hand counter is still (0,0)', () => {
  const game = fakeGame({ hand: { x: 0, y: 0 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  assert.equal(run(game, sync, 1000), 0);
});

// ---- unchanged behaviour -----------------------------------------------------------------------

test('a hand already on the pointer is left alone, including the 2 px the game clamps short of the corner', () => {
  const game = fakeGame({ hand: { x: 637, y: 477 }, cursor: { x: 639, y: 479 } });
  const sync = new MenuHandSync(game.host);
  assert.equal(run(game, sync, 500), 0);
  assert.equal(game.queueCalls, 0);
});

test('nothing is injected during gameplay, whatever the hand counter says', () => {
  const game = fakeGame({ state: 5, hand: { x: 320, y: 220 }, cursor: { x: 40, y: 400 } });
  const sync = new MenuHandSync(game.host);
  assert.equal(run(game, sync, 1000), 0);
});

test('a hand counter outside the picture is not the menu hand', () => {
  const game = fakeGame({ hand: { x: 9000, y: -4 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  assert.equal(run(game, sync, 500), 0);
});

test('a game that ignores the deltas is retried a bounded number of times, then left alone', () => {
  const game = fakeGame({ drains: false });
  // An ignoring game never drains, so pending would pile up; model it as one that discards the queue.
  const original = game.drain;
  game.drain = () => { original(); game.queued = []; };
  const sync = new MenuHandSync(game.host);
  run(game, sync, 1900);
  assert.equal(game.queueCalls, 3);
  // It may try again much later, in case the game started reading the mouse after all.
  run(game, sync, 2500);
  assert.ok(game.queueCalls > 3 && game.queueCalls <= 6, `calls ${game.queueCalls}`);
});

test('leaving gameplay for the menu re-arms the sync with a fresh budget', () => {
  const game = fakeGame({ drains: false });
  const original = game.drain;
  game.drain = () => { original(); if (!game.drains) game.queued = []; };
  const sync = new MenuHandSync(game.host);
  run(game, sync, 1000);
  assert.equal(game.queueCalls, 3);
  game.state = 5;
  run(game, sync, 200);
  game.state = 9;
  game.drains = true;
  game.hand = { x: 5, y: 5 };
  run(game, sync, 600);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
});

test('an unreadable guest or queue (no memory yet, torn read) is a no-op', () => {
  const none = new MenuHandSync({ readInt32: () => null, cursor: () => null, pending: () => null, queue: () => assert.fail('must not queue') });
  assert.equal(none.tick(1000), false);
  const game = fakeGame();
  const torn = new MenuHandSync({ ...game.host, pending: () => null, queue: () => assert.fail('must not queue') });
  assert.equal(torn.tick(1000), false);
  assert.equal(torn.tick(1100), false);
});
