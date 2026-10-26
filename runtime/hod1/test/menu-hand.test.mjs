import assert from 'node:assert/strict';
import test from 'node:test';
import { HAND_X_VA, HAND_Y_VA, PLAY_STATE_VA, MenuHandSync } from '../../dist/hod1/menu-hand.js';

const MAX_X = 637;
const MAX_Y = 477;
const clamp = (v, max) => Math.min(max, Math.max(0, v));

/**
 * A stand-in for the guest that models what was measured on the real game. A pointer move sets the
 * absolute cursor at once and adds the same relative delta to the GetDeviceState accumulators (what
 * `pending()` reads). The game polls every `pollMs`, takes the accumulators (exchanges them with 0)
 * and adds what it took to its own clamped hand counter `lagMs` later (20-55 ms measured between
 * the accumulator emptying and the hand moving). Corrections travel through the same accumulators.
 */
function fakeGame({
  hand = { x: 5, y: 5 }, cursor = { x: 320, y: 240 }, state = 9, drains = true, pollMs = 32, lagMs = 40,
} = {}) {
  const game = {
    hand: { ...hand }, cursor: { ...cursor }, state, drains, now: 0, queueCalls: 0,
    acc: { x: 0, y: 0 }, inFlight: [], injected: [], trace: [],
  };
  game.host = {
    readInt32(va) {
      if (va === HAND_X_VA) return game.hand.x;
      if (va === HAND_Y_VA) return game.hand.y;
      if (va === PLAY_STATE_VA) return game.state;
      throw new Error(`unexpected read ${va.toString(16)}`);
    },
    cursor: () => ({ ...game.cursor }),
    pending: () => ({ ...game.acc }),
    queue(dx, dy) {
      game.queueCalls++;
      game.injected.push({ dx, dy, at: game.now });
      game.acc.x += dx;
      game.acc.y += dy;
    },
  };
  // The browser path: the cursor jumps and the matching relative delta enters the accumulators.
  game.movePointer = (x, y) => {
    game.acc.x += x - game.cursor.x;
    game.acc.y += y - game.cursor.y;
    game.cursor = { x, y };
  };
  game.step = (dt) => {
    const before = game.now;
    game.now += dt;
    // The game's poll lands on multiples of pollMs; the taken motion reaches the hand lagMs later.
    if (game.drains && Math.floor(game.now / pollMs) > Math.floor(before / pollMs)) {
      if (game.acc.x || game.acc.y) game.inFlight.push({ dx: game.acc.x, dy: game.acc.y, at: game.now });
      game.acc = { x: 0, y: 0 };
    } else if (!game.drains) {
      game.acc = { x: 0, y: 0 };
    }
    const done = game.inFlight.filter((e) => game.now - e.at >= lagMs);
    game.inFlight = game.inFlight.filter((e) => game.now - e.at < lagMs);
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
    game.step(16);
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

const POLLS = [16, 33, 50];
const LAGS = [0, 16, 32, 48, 60];
function everyTiming(body) {
  for (const pollMs of POLLS) for (const lagMs of LAGS) body({ pollMs, lagMs }, `poll ${pollMs} lag ${lagMs}`);
}

test('menu hand starts at (5,5) while the pointer is at the centre: the hand is pulled onto the pointer once', () => {
  const game = fakeGame();
  const sync = new MenuHandSync(game.host);
  run(game, sync, 800);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
  assert.equal(game.queueCalls, 1);
  assert.deepEqual({ dx: game.injected[0].dx, dy: game.injected[0].dy }, { dx: 315, dy: 235 });
});

test('the hand follows the pointer to the far corner instead of keeping the entry offset', () => {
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

// ---- the race Native QA found in c7d8795 -------------------------------------------------------

test('a fast move on an aligned hand is not doubled: no correction, no overshoot (479,359 -> 575,383)', () => {
  everyTiming((timing, label) => {
    const game = settledAt(479, 359, timing);
    const sync = new MenuHandSync(game.host);
    run(game, sync, 400);
    game.trace.length = 0;
    game.movePointer(575, 383);
    run(game, sync, 800);
    assert.equal(game.queueCalls, 0, label);
    assert.deepEqual(game.hand, { x: 575, y: 383 }, label);
    assertNoOvershoot(game.trace, { x: 479, y: 359 }, { x: 575, y: 383 });
  });
});

test('a large jump after an outer resize does not clamp the hand into the corner (575,383 -> 223,167)', () => {
  everyTiming((timing, label) => {
    const game = settledAt(575, 383, timing);
    const sync = new MenuHandSync(game.host);
    run(game, sync, 400);
    game.trace.length = 0;
    game.movePointer(223, 167);
    run(game, sync, 800);
    assert.equal(game.queueCalls, 0, label);
    assert.deepEqual(game.hand, { x: 223, y: 167 }, label);
    assertNoOvershoot(game.trace, { x: 575, y: 383 }, { x: 223, y: 167 });
    assert.ok(game.trace.every((p) => p.x > 0 || p.y > 0), label);
  });
});

test('a constant-velocity sweep never triggers a correction while the hand trails it by the game latency', () => {
  // Identical (cursor - hand) on consecutive frames is exactly what a trailing hand looks like; a
  // rule that confirms an error by seeing it twice would "correct" this and double the motion.
  everyTiming((timing, label) => {
    const game = settledAt(100, 100, timing);
    const sync = new MenuHandSync(game.host);
    run(game, sync, 300);
    for (let i = 1; i <= 80; i++) {
      game.movePointer(100 + i * 6, 100 + i * 4);
      run(game, sync, 16);
    }
    assert.equal(game.queueCalls, 0, label);
    run(game, sync, 800);
    assert.equal(game.queueCalls, 0, label);
    assert.deepEqual(game.hand, game.cursor, label);
  });
});

test('bursts of fast jumps, one frame apart, are never corrected and end exactly on the pointer', () => {
  everyTiming((timing, label) => {
    const game = settledAt(320, 240, timing);
    const sync = new MenuHandSync(game.host);
    run(game, sync, 300);
    for (const [x, y] of [[480, 120], [90, 400], [610, 60], [30, 450], [320, 348]]) {
      game.movePointer(x, y);
      run(game, sync, 16);
    }
    run(game, sync, 800);
    assert.equal(game.queueCalls, 0, label);
    assert.deepEqual(game.hand, { x: 320, y: 348 }, label);
  });
});

test('nothing is corrected while motion is still in the accumulators, even when the hand is far off', () => {
  const game = fakeGame({ hand: { x: 5, y: 5 }, cursor: { x: 5, y: 5 }, pollMs: 100000, lagMs: 0 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 200);
  game.movePointer(500, 400);
  // The game has not polled yet: the whole move still sits in the accumulators.
  assert.equal(run(game, sync, 400), 0);
  assert.deepEqual(game.acc, { x: 495, y: 395 });
});

test('a real offset behind a move is corrected once, by exactly the missing amount, only after the motion settles', () => {
  everyTiming((timing, label) => {
    const game = fakeGame({ hand: { x: 100, y: 100 }, cursor: { x: 300, y: 250 }, ...timing });
    const sync = new MenuHandSync(game.host);
    game.movePointer(400, 300);
    run(game, sync, 800);
    assert.equal(game.queueCalls, 1, label);
    assert.deepEqual({ dx: game.injected[0].dx, dy: game.injected[0].dy }, { dx: 200, dy: 150 }, label);
    assert.ok(game.injected[0].at >= 100, `${label}: corrected at ${game.injected[0].at} ms, before the quiet period`);
    assert.deepEqual(game.hand, { x: 400, y: 300 }, label);
  });
});

test('a hand clamped into the corner after the menu was seen is a real position and is corrected', () => {
  const game = fakeGame({ hand: { x: 320, y: 240 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 300);
  game.hand = { x: 0, y: 0 };
  run(game, sync, 800);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
  assert.equal(game.queueCalls, 1);
});

test('one correction is applied once even though the game takes a long time to take it', () => {
  const game = fakeGame({ pollMs: 200, lagMs: 150 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 1500);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
  assert.equal(game.queueCalls, 1);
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
  const sync = new MenuHandSync(game.host);
  run(game, sync, 1900);
  assert.equal(game.queueCalls, 3);
  // It may try again much later, in case the game started reading the mouse after all.
  run(game, sync, 2500);
  assert.ok(game.queueCalls > 3 && game.queueCalls <= 6, `calls ${game.queueCalls}`);
});

test('leaving gameplay for the menu re-arms the sync with a fresh budget', () => {
  const game = fakeGame({ drains: false });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 1000);
  assert.equal(game.queueCalls, 3);
  game.state = 5;
  run(game, sync, 200);
  game.state = 9;
  game.drains = true;
  game.hand = { x: 5, y: 5 };
  run(game, sync, 800);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
});

test('an unreadable guest or accumulator (no memory yet) is a no-op', () => {
  const none = new MenuHandSync({ readInt32: () => null, cursor: () => null, pending: () => null, queue: () => assert.fail('must not queue') });
  assert.equal(none.tick(1000), false);
  const game = fakeGame();
  const unread = new MenuHandSync({ ...game.host, pending: () => null, queue: () => assert.fail('must not queue') });
  assert.equal(unread.tick(1000), false);
  assert.equal(unread.tick(1500), false);
});
