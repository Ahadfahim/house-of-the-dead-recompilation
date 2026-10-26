import assert from 'node:assert/strict';
import test from 'node:test';
import { HAND_X_VA, HAND_Y_VA, PLAY_STATE_VA, MenuHandSync } from '../../dist/hod1/menu-hand.js';

/**
 * A stand-in for the guest: the hand integrates the relative deltas it is given (after a drain
 * delay) and clamps to the menu's range, exactly like THOTD's own counter.
 */
function fakeGame({ hand = { x: 5, y: 5 }, cursor = { x: 320, y: 240 }, state = 9, drains = true, drainMs = 40 } = {}) {
  const game = { hand: { ...hand }, cursor: { ...cursor }, state, drains, queued: [], queueCalls: 0, now: 0 };
  game.host = {
    readInt32(va) {
      if (va === HAND_X_VA) return game.hand.x;
      if (va === HAND_Y_VA) return game.hand.y;
      if (va === PLAY_STATE_VA) return game.state;
      throw new Error(`unexpected read ${va.toString(16)}`);
    },
    cursor: () => ({ ...game.cursor }),
    queue(dx, dy) {
      game.queueCalls++;
      game.queued.push({ dx, dy, at: game.now });
    },
  };
  // Move the pointer the way the browser does: the cursor jumps, the hand follows by the same delta.
  game.movePointer = (x, y) => {
    const dx = x - game.cursor.x;
    const dy = y - game.cursor.y;
    game.cursor = { x, y };
    game.hand.x = Math.min(637, Math.max(0, game.hand.x + dx));
    game.hand.y = Math.min(477, Math.max(0, game.hand.y + dy));
  };
  game.drain = () => {
    const ready = game.queued.filter((e) => game.now - e.at >= drainMs);
    game.queued = game.queued.filter((e) => game.now - e.at < drainMs);
    if (!game.drains) return;
    for (const e of ready) {
      game.hand.x = Math.min(637, Math.max(0, game.hand.x + e.dx));
      game.hand.y = Math.min(477, Math.max(0, game.hand.y + e.dy));
    }
  };
  return game;
}

/** Run the sync for `ms` of simulated 60 Hz frames. */
function run(game, sync, ms) {
  let injected = 0;
  for (let t = 0; t < ms; t += 16) {
    game.now += 16;
    game.drain();
    if (sync.tick(game.now)) injected++;
  }
  return injected;
}

test('menu hand starts at (5,5) while the pointer is at the centre: the hand is pulled onto the pointer', () => {
  const game = fakeGame();
  const sync = new MenuHandSync(game.host);
  sync.noteMove(game.now);
  run(game, sync, 600);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
});

test('the hand follows the pointer all the way to the far corner instead of keeping the entry offset', () => {
  // The user's bug: slow sweep centre -> bottom-right left the hand ~300 px up-left of the pointer.
  const game = fakeGame();
  const sync = new MenuHandSync(game.host);
  for (let i = 1; i <= 60; i++) {
    game.movePointer(320 + Math.round((570 - 320) * i / 60), 240 + Math.round((398 - 240) * i / 60));
    sync.noteMove(game.now);
    run(game, sync, 16);
  }
  run(game, sync, 800);
  assert.ok(Math.abs(game.hand.x - game.cursor.x) <= 3, `x ${game.hand.x} vs ${game.cursor.x}`);
  assert.ok(Math.abs(game.hand.y - game.cursor.y) <= 3, `y ${game.hand.y} vs ${game.cursor.y}`);
});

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

test('nothing is injected on the title screen, where the hand counter is still (0,0)', () => {
  const game = fakeGame({ hand: { x: 0, y: 0 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  assert.equal(run(game, sync, 1000), 0);
});

test('a hand counter outside the picture is not the menu hand', () => {
  const game = fakeGame({ hand: { x: 9000, y: -4 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  assert.equal(run(game, sync, 500), 0);
});

test('one correction is applied once even though the game takes a few frames to drain it', () => {
  const game = fakeGame({ drainMs: 120 });
  const sync = new MenuHandSync(game.host);
  run(game, sync, 700);
  assert.equal(game.queueCalls, 1);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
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

test('while the pointer moves, a few pixels of drain lag are ignored but a clear offset is corrected', () => {
  const game = fakeGame({ hand: { x: 300, y: 220 }, cursor: { x: 320, y: 240 } });
  const sync = new MenuHandSync(game.host);
  sync.noteMove(game.now);
  game.now += 16;
  assert.equal(sync.tick(game.now), false, '20 px behind while moving is just lag');
  game.hand = { x: 100, y: 100 };
  assert.equal(sync.tick(game.now), true, '220 px behind while moving is the entry offset');
  assert.deepEqual(game.queued.map(({ dx, dy }) => ({ dx, dy })), [{ dx: 220, dy: 140 }]);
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
  run(game, sync, 600);
  assert.deepEqual(game.hand, { x: 320, y: 240 });
});

test('an unreadable guest (no memory yet) is a no-op', () => {
  const sync = new MenuHandSync({ readInt32: () => null, cursor: () => null, queue: () => assert.fail('must not queue') });
  assert.equal(sync.tick(1000), false);
});
