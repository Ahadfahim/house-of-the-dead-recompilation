import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { AIM_MAX, EMBED_APP_ID, Hod1Runtime } from '../../dist/hod1/index.js';

function hexToBytes(hex) {
  return new Uint8Array(Buffer.from(hex, 'hex')).buffer;
}

function installDomStubs() {
  const createdUrls = [];
  const revokedUrls = [];

  class FakeMouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.clientX = Number(init.clientX ?? 0);
      this.clientY = Number(init.clientY ?? 0);
      this.button = Number(init.button ?? 0);
      this.buttons = Number(init.buttons ?? 0);
    }
  }

  const screenEvents = [];
  const winEvents = [];
  const hod1Calls = [];

  const screenCanvas = {
    width: 640,
    height: 480,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 640, height: 480 }),
    dispatchEvent: (ev) => {
      screenEvents.push(ev);
      return true;
    },
  };

  const iframeWindow = {
    MouseEvent: FakeMouseEvent,
    document: {
      getElementById: (id) => (id === 'screen' ? screenCanvas : null),
    },
    hod1Input: {
      set: (slot, state) => hod1Calls.push({ slot, state }),
    },
    wineShell: {
      runningApps: [],
      stopAllApps: () => {},
    },
    dispatchEvent: (ev) => {
      winEvents.push(ev);
      return true;
    },
  };

  const appendedFrames = [];
  const container = {
    appendChild: (el) => {
      el.contentWindow = iframeWindow;
      el.contentDocument = iframeWindow.document;
      appendedFrames.push(el);
      return el;
    },
  };

  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.location = new URL('http://127.0.0.1:8095/demo/');
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
    crossOriginIsolated: false,
  };
  globalThis.document = {
    activeElement: null,
    body: container,
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: (tag) => {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            fillStyle: '#000',
            fillRect: () => {},
            drawImage: () => {},
            save: () => {},
            restore: () => {},
          }),
        };
      }
      if (tag === 'iframe') {
        return {
          style: {},
          setAttribute: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          remove: function () {
            this.removed = true;
          },
        };
      }
      return { style: {} };
    },
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let blobSeq = 0;
  URL.createObjectURL = () => {
    const u = `blob:http://127.0.0.1:8095/mock-${++blobSeq}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    revokedUrls.push(u);
  };

  // Stub crypto.subtle.digest so fake THOTD.EXE and GAMEBIOS.DLL pass hash verification
  const origDigest = crypto.subtle.digest.bind(crypto.subtle);
  crypto.subtle.digest = async (algo, data) => {
    const bytes = new Uint8Array(data);
    if (bytes.length === 1 && bytes[0] === 0xee) {
      return hexToBytes('63b57767005e37a21c6955c0f8d58798daff899c28f3b113e9898e36849f42ed');
    }
    if (bytes.length === 1 && bytes[0] === 0xdd) {
      return hexToBytes('08660cae4bddf37e4b3cc98a9c131c941675430f5447b8149471e7df22d913ac');
    }
    return origDigest(algo, data);
  };

  return {
    appendedFrames,
    screenEvents,
    winEvents,
    hod1Calls,
    createdUrls,
    revokedUrls,
    iframeWindow,
    restore() {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      crypto.subtle.digest = origDigest;
    },
  };
}

function makeFakeFileList() {
  const items = [
    { name: 'THOTD.EXE', webkitRelativePath: 'HOD1/THOTD.EXE', bytes: new Uint8Array([0xee]) },
    { name: 'GAMEBIOS.DLL', webkitRelativePath: 'HOD1/GAMEBIOS.DLL', bytes: new Uint8Array([0xdd]) },
    { name: 'THOTD.CFG', webkitRelativePath: 'HOD1/THOTD.CFG', bytes: new Uint8Array(396) },
    { name: 'Track02.ogg', webkitRelativePath: 'HOD1/Music/Track02.ogg', bytes: new Uint8Array([0x4f, 0x67, 0x67, 0x53]) },
    { name: 'Track12.ogg', webkitRelativePath: 'HOD1/Music/Track12.ogg', bytes: new Uint8Array([0x4f, 0x67, 0x67, 0x53]) },
  ].map((entry) => {
    const file = new File([entry.bytes], entry.name);
    Object.defineProperty(file, 'webkitRelativePath', { value: entry.webkitRelativePath });
    return file;
  });
  return {
    length: items.length,
    item: (i) => items[i] ?? null,
  };
}

test('Hod1Runtime: stop() and dispose() during start() promptly reject waitForGuest()', async () => {
  const env = installDomStubs();
  try {
    const rt = new Hod1Runtime({ baseUrl: 'http://127.0.0.1:8095/berrry/' });
    await rt.load(makeFakeFileList(), { audioContext: null });

    // Start 1: stop() while awaiting waitForGuest() must reject immediately
    const t0 = Date.now();
    const startPromise1 = rt.start();
    const stopPromise = rt.stop();
    await assert.rejects(startPromise1, /stopped during start/i);
    await stopPromise;
    assert.ok(Date.now() - t0 < 1000, 'stop() should reject start() immediately without waiting for timeout');

    // Start 2: dispose() while awaiting waitForGuest() must reject immediately
    const t1 = Date.now();
    const startPromise2 = rt.start();
    rt.dispose();
    await assert.rejects(startPromise2, /stopped during start/i);
    assert.ok(Date.now() - t1 < 1000, 'dispose() should reject start() immediately without waiting for timeout');
  } finally {
    env.restore();
  }
});

test('Hod1Runtime: start() fails fast when the runtime frame is refused (X-Frame-Options/frame-ancestors under a cross-origin top frame)', async () => {
  const env = installDomStubs();
  try {
    // A refused frame has no accessible document, so no status line ever appears.
    const body = globalThis.document.body;
    const append = body.appendChild;
    body.appendChild = (el) => {
      append(el);
      el.contentDocument = null;
      el.contentWindow = null;
      return el;
    };
    const rt = new Hod1Runtime({ baseUrl: 'http://127.0.0.1:8095/berrry/' });
    await rt.load(makeFakeFileList(), { audioContext: null });
    const t0 = Date.now();
    await assert.rejects(rt.start(), /could not be loaded in this frame/i);
    assert.ok(Date.now() - t0 < 10_000, 'a refused frame must not wait out the 180s start timeout');
    assert.ok(env.appendedFrames[0].removed, 'the refused frame is removed');
    rt.dispose();
  } finally {
    env.restore();
  }
});

test('Hod1Runtime: load() configures hod1Gamebios, cdAudio track map, relativeMouse=false, and setInput() forwards P1 menu mouse events', async () => {
  const env = installDomStubs();
  try {
    const rt = new Hod1Runtime({ baseUrl: 'http://127.0.0.1:8095/berrry/' });
    await rt.load(makeFakeFileList(), { audioContext: null });

    // Allow guestRunning() to succeed on first tick
    env.iframeWindow.wineShell.runningApps = [{ wine: { running: true } }];
    await rt.start();

    assert.equal(env.appendedFrames.length, 1);
    const embedded = env.appendedFrames[0].wineEmbeddedApps?.[EMBED_APP_ID];
    assert.ok(embedded, 'embedded app entry should be registered on iframe');
    assert.equal(embedded.relativeMouse, false);
    assert.deepEqual(embedded.builtinDlls, ['comctl32.dll']);
    assert.deepEqual(embedded.hod1Gamebios, { p1: 5, p2: 6, freePlay: true });
    assert.ok(embedded.cdAudio, 'cdAudio should be configured when Music/TrackNN.ogg files exist');
    assert.equal(embedded.cdAudio.firstTrack, 1);
    assert.equal(embedded.cdAudio.lastTrack, 12);
    assert.deepEqual(embedded.cdAudio.dataTracks, [1]);
    assert.match(String(embedded.cdAudio.trackFiles[2]), /^blob:http:\/\/127\.0\.0\.1:8095\/mock-\d+#\/Music\/Track02\.ogg$/);
    assert.match(String(embedded.cdAudio.trackFiles[12]), /^blob:http:\/\/127\.0\.0\.1:8095\/mock-\d+#\/Music\/Track12\.ogg$/);

    // P1 move + trigger press + release forwards to both hod1Input and #screen canvas MouseEvents
    rt.setInput(1, { aimX: Math.round(AIM_MAX * 0.5), aimY: Math.round(AIM_MAX * 0.46), trigger: true, reload: false, start: false });
    rt.setInput(1, { aimX: Math.round(AIM_MAX * 0.5), aimY: Math.round(AIM_MAX * 0.46), trigger: false, reload: false, start: false });
    // P2 trigger forwards to hod1Input only (does not dispatch P1 canvas mouse events)
    const screenCountAfterP1 = env.screenEvents.length;
    rt.setInput(2, { aimX: Math.round(AIM_MAX * 0.7), aimY: Math.round(AIM_MAX * 0.5), trigger: true, reload: false, start: false });

    assert.equal(env.hod1Calls.length, 3);
    assert.equal(env.hod1Calls[0].slot, 1);
    assert.equal(env.hod1Calls[0].state.trigger, true);
    assert.equal(env.hod1Calls[2].slot, 2);
    assert.equal(env.screenEvents.length, screenCountAfterP1, 'P2 setInput must not dispatch DOM mouse events');
    assert.deepEqual(
      env.screenEvents.map((e) => e.type),
      ['mousemove', 'mousedown', 'mousemove', 'mouseup'],
    );
    assert.equal(env.winEvents.length, 1);
    assert.equal(env.winEvents[0].type, 'mouseup');

    await rt.stop();
  } finally {
    env.restore();
  }
});

test('Hod1Runtime: setInput() maps P1 aim onto the letterboxed picture, not the whole berrry canvas', async () => {
  const env = installDomStubs();
  try {
    const rt = new Hod1Runtime({ baseUrl: 'http://127.0.0.1:8095/berrry/' });
    await rt.load(makeFakeFileList(), { audioContext: null });
    // berrry's 960x686 canvas shows the 4:3 picture in x 22..937 (see renderer.getPresentedRectClient).
    env.iframeWindow.wineShell.runningApps = [{
      wine: { running: true, renderer: { getPresentedRectClient: () => ({ x: 22, y: 0, w: 915, h: 686 }) } },
    }];
    await rt.start();

    rt.setInput(1, { aimX: Math.round(AIM_MAX * 0.25), aimY: 0, trigger: false, reload: false, start: false });
    const move = env.screenEvents.at(-1);
    assert.equal(move.type, 'mousemove');
    // 0.25 of the picture, not 0.25 of the canvas (10 + 0.25 * 640 = 170 in the stub's canvas rect).
    assert.ok(Math.abs(move.clientX - (22 + 0.25 * 915)) < 0.01, `clientX ${move.clientX}`);
    assert.equal(move.clientY, 0);

    // A runtime build without the helper keeps the old whole-canvas mapping.
    env.iframeWindow.wineShell.runningApps = [{ wine: { running: true, renderer: {} } }];
    rt.setInput(1, { aimX: Math.round(AIM_MAX * 0.5), aimY: Math.round(AIM_MAX * 0.5), trigger: false, reload: false, start: false });
    assert.ok(Math.abs(env.screenEvents.at(-1).clientX - (10 + 0.5 * 640)) < 0.01);

    await rt.stop();
  } finally {
    env.restore();
  }
});
