// Two-client browser acceptance for the Activity shell, using the labelled TEST FIXTURE.
//
//   npm run build            # once: produces server/dist
//   npm run accept:browser   # [-- --out <evidence dir>] [--chrome <path>] [--headed]
//
// It proves TRANSPORT only (host encode -> server -> guest decode, input relay, reconnect). It
// says nothing about the original game, and it never runs inside Discord. It starts its own
// loopback server (INSECURE dev mode, free port) and three separate installed-Chrome processes with
// throwaway profiles, drives them over the Chrome DevTools Protocol (no new dependencies: it uses
// the `ws` package the server already depends on), and stops only what it started.
//
// Instrumentation is injected into both pages before any app code runs (see PAGE_SCRIPT): it
// tracks live WebCodecs/AudioContext/WebSocket objects, taps the guest's audio output with an
// AnalyserNode, and lets the harness drop the socket the way a network failure would.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const WebSocket = require('ws');

// ---- options ------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const headed = argv.includes('--headed');
const outDir = path.resolve(opt('out', path.join(os.tmpdir(), `hod1-accept-${Date.now()}`)));
mkdirSync(outDir, { recursive: true });

function findChrome() {
  const candidates = [
    opt('chrome', ''),
    process.env.HOD1_CHROME ?? '',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const found = candidates.find((c) => c !== '' && existsSync(c));
  if (found === undefined) throw new Error('Chrome not found; pass --chrome <path> or set HOD1_CHROME');
  return found;
}

// ---- small helpers ------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const logLines = [];
function log(msg) {
  const line = `${new Date().toISOString().slice(11, 23)} ${msg}`;
  logLines.push(line);
  console.log(line);
}
function check(name, pass, detail = '') {
  results.push({ name, pass: Boolean(pass), detail: String(detail) });
  log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
  return Boolean(pass);
}
async function until(fn, timeoutMs, what, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = undefined;
      void error;
    }
    await sleep(stepMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
function runNode(args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}\n${out.slice(-2000)}`))));
  });
}
/** Environment for children: ours minus anything that looks like a credential or app config. */
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(DISCORD_|HOD1_|VITE_)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

// ---- Chrome DevTools Protocol client ------------------------------------------------------

class Page {
  constructor(label, ws) {
    this.label = label;
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.console = []; // {type, text}
    this.exceptions = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p === undefined) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
        this.console.push({ type: msg.params.type, text: text.slice(0, 300) });
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.exceptions.push((d.exception?.description ?? d.text ?? 'exception').slice(0, 400));
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  /** Evaluate an expression (awaiting promises) and return its JSON value. */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }
  async goto(url) {
    await this.send('Page.navigate', { url });
  }
  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(outDir, file), Buffer.from(r.data, 'base64'));
  }
  async mouse(type, x, y, extra = {}) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
  }
  /** Click a button whose text starts with `prefix`. */
  async clickButton(prefix) {
    const point = await this.eval(`(() => {
      const b = [...document.querySelectorAll('button')].find((e) => e.textContent.startsWith(${JSON.stringify(prefix)}));
      if (!b || b.disabled) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (point === null) return false;
    await this.mouse('mouseMoved', point.x, point.y);
    await this.mouse('mousePressed', point.x, point.y, { button: 'left', buttons: 1, clickCount: 1 });
    await this.mouse('mouseReleased', point.x, point.y, { button: 'left', buttons: 0, clickCount: 1 });
    return true;
  }
}

class Browser {
  constructor(label, chromePath) {
    this.label = label;
    this.profile = mkdtempSync(path.join(os.tmpdir(), `hod1-chrome-${label}-`));
    const args = [
      `--user-data-dir=${this.profile}`,
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1000,760',
      ...(headed ? [] : ['--headless=new']),
      'about:blank',
    ];
    this.proc = spawn(chromePath, args, { stdio: 'ignore' });
    this.exited = false;
    this.exitStatus = null;
    this.proc.on('exit', (code, signal) => { this.exited = true; this.exitStatus = { code, signal }; });
  }
  async connect() {
    const file = path.join(this.profile, 'DevToolsActivePort');
    const port = Number(
      (await until(() => (existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0] : false), 20000, `${this.label} DevToolsActivePort`)),
    );
    this.port = port;
    this.lastTargets = [];
    const target = await until(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      this.lastTargets = list.map((item) => `${item.type}:${item.url}`);
      return list.find((t) => t.type === 'page');
    }, 20000, `${this.label} page target (exit=${JSON.stringify(this.exitStatus)} targets=${JSON.stringify(this.lastTargets)})`);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    this.page = new Page(this.label, ws);
    await this.page.send('Page.enable');
    await this.page.send('Runtime.enable');
    await this.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SCRIPT });
    this.version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).Browser;
    return this.page;
  }
  async stop() {
    try {
      this.page?.ws.close();
    } catch {
      /* ignore */
    }
    if (!this.exited) {
      this.proc.kill();
      await Promise.race([new Promise((r) => this.proc.once('exit', r)), sleep(5000)]);
    }
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(this.profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }
}

// ---- in-page instrumentation --------------------------------------------------------------

const PAGE_SCRIPT = `(() => {
  if (window.__acc) return;
  const acc = (window.__acc = { created: {}, objs: {}, audio: { windows: 0, active: 0, peak: 0, sumSq: 0, n: 0 }, inputs: [] });
  const live = {
    VideoEncoder: (o) => o.state !== 'closed',
    VideoDecoder: (o) => o.state !== 'closed',
    AudioEncoder: (o) => o.state !== 'closed',
    AudioDecoder: (o) => o.state !== 'closed',
    AudioContext: (o) => o.state !== 'closed',
    WebSocket: (o) => o.readyState <= 1,
  };
  for (const name of Object.keys(live)) {
    const Orig = window[name];
    if (typeof Orig !== 'function') continue;
    acc.objs[name] = [];
    const T = class extends Orig {
      constructor(...a) { super(...a); acc.objs[name].push(this); }
    };
    Object.defineProperty(T, 'name', { value: name });
    window[name] = T;
  }
  acc.live = () => Object.fromEntries(Object.entries(acc.objs).map(([k, v]) => [k, v.filter(live[k]).length]));
  acc.createdCounts = () => Object.fromEntries(Object.entries(acc.objs).map(([k, v]) => [k, v.length]));
  acc.dropWs = () => {
    const open = acc.objs.WebSocket.filter((w) => w.readyState === 1);
    open.forEach((w) => w.close(4000, 'acceptance: simulated network drop'));
    return open.length;
  };
  // Tap whatever AudioWorkletNode reaches the destination (the guest's playback worklet).
  const taps = [];
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = connect.call(this, dest, ...rest);
    try {
      if (dest instanceof AudioDestinationNode && this instanceof AudioWorkletNode) {
        const an = this.context.createAnalyser();
        an.fftSize = 2048;
        connect.call(this, an);
        taps.push(an);
      }
    } catch (e) { /* instrumentation must never break the app */ }
    return r;
  };
  const buf = new Float32Array(2048);
  setInterval(() => {
    for (const an of taps) {
      an.getFloatTimeDomainData(buf);
      let peak = 0, sq = 0;
      for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > peak) peak = v; sq += v * v; }
      const a = acc.audio;
      a.windows++; a.n += buf.length; a.sumSq += sq; if (peak > a.peak) a.peak = peak;
      if (peak > 0.01) a.active++;
    }
  }, 30);
  acc.audioReset = () => { Object.assign(acc.audio, { windows: 0, active: 0, peak: 0, sumSq: 0, n: 0 }); };
  acc.audioRead = () => ({ ...acc.audio, rms: acc.audio.n ? Math.sqrt(acc.audio.sumSq / acc.audio.n) : 0, taps: taps.length });
  // Distinct-picture sampler for the displayed (decoded) canvas.
  acc.frameHash = () => {
    const c = document.querySelector('#viewport canvas');
    if (!c || !c.width) return null;
    const s = document.createElement('canvas'); s.width = 32; s.height = 24;
    const x = s.getContext('2d', { willReadFrequently: true });
    x.drawImage(c, 0, 0, 32, 24);
    const d = x.getImageData(0, 0, 32, 24).data;
    let h = 2166136261, sum = 0, sq = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = d[i] + d[i + 1] + d[i + 2];
      h = Math.imul(h ^ l, 16777619) >>> 0; sum += l; sq += l * l;
    }
    const n = d.length / 4, mean = sum / n;
    return { hash: h, std: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
  };
  // Host side: record what the runtime is told (installed once hosting starts).
  acc.watchRuntime = () => {
    const rt = window.__hod1 && window.__hod1.runtime;
    if (!rt || rt.__watched) return !!(rt && rt.__watched);
    const orig = rt.setInput.bind(rt);
    rt.setInput = (slot, inp) => {
      acc.inputs.push({ slot, aimX: inp.aimX, aimY: inp.aimY, trigger: inp.trigger, reload: inp.reload, start: inp.start });
      return orig(slot, inp);
    };
    rt.__watched = true;
    return true;
  };
  // Picture rectangle (CSS px) of the displayed canvas, same contain/centre geometry as the app.
  acc.pictureRect = () => {
    const c = document.querySelector('#viewport canvas');
    const b = c.getBoundingClientRect();
    const s = Math.min(b.width / c.width, b.height / c.height);
    const w = c.width * s, h = c.height * s;
    return { left: b.left + (b.width - w) / 2, top: b.top + (b.height - h) / 2, width: w, height: h };
  };
  acc.ui = () => ({
    role: document.getElementById('role-badge').hidden ? '' : document.getElementById('role-badge').textContent,
    status: document.getElementById('conn-status').textContent,
    stats: document.getElementById('stats').hidden ? '' : document.getElementById('stats').textContent,
    roster: [...document.querySelectorAll('#roster li')].map((li) => li.textContent),
    overlay: document.getElementById('overlay').hidden ? '' : document.getElementById('overlay').textContent,
    log: [...document.querySelectorAll('#log li')].slice(0, 12).map((li) => li.textContent),
  });
})();`;

// ---- scenario helpers ----------------------------------------------------------------------

const ui = (p) => p.eval('window.__acc.ui()');
const live = (p) => p.eval('window.__acc.live()');

/** Sample the displayed canvas; returns {distinct, minStd, samples}. */
async function sampleVideo(p, ms = 3000, every = 120) {
  const hashes = new Set();
  let minStd = Infinity;
  let samples = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const f = await p.eval('window.__acc.frameHash()');
    if (f) {
      hashes.add(f.hash);
      minStd = Math.min(minStd, f.std);
      samples++;
    }
    await sleep(every);
  }
  return { distinct: hashes.size, minStd: minStd === Infinity ? 0 : Math.round(minStd), samples };
}

async function sampleAudio(p, ms = 3000) {
  await p.eval('window.__acc.audioReset()');
  await sleep(ms);
  return p.eval('window.__acc.audioRead()');
}

const num = (stats, re) => {
  const m = re.exec(stats);
  return m ? Number(m[1]) : NaN;
};

/** A "good stream" assertion group for the guest; label distinguishes the phase. */
async function assertGuestStream(guest, phase) {
  const video = await sampleVideo(guest);
  check(`${phase}: guest displays changing decoded video`, video.distinct >= 8 && video.minStd > 10, `distinct=${video.distinct}/${video.samples} minStd=${video.minStd}`);
  const audio = await sampleAudio(guest);
  check(
    `${phase}: guest received non-silent audio`,
    audio.taps >= 1 && audio.active >= 3 && audio.peak > 0.02 && audio.rms > 0.002,
    `taps=${audio.taps} activeWindows=${audio.active}/${audio.windows} peak=${audio.peak.toFixed(3)} rms=${audio.rms.toFixed(4)}`,
  );
  const s = (await ui(guest)).stats;
  const fps = num(s, /fps (\d+)/);
  check(`${phase}: guest decode fps reported`, fps >= 10, `stats fps=${fps}; ${s.replace(/\n/g, ' | ')}`);
}

const FRACTIONS = { host: [0.75, 0.25], guest: [0.25, 0.75] };
const toAim = (f) => Math.round(f * 65535);

/** Both players point at distinct spots and click; verify what the host runtime was told. */
async function assertInputs(host, guest, phase) {
  await host.eval('window.__acc.watchRuntime()');
  await host.eval('window.__acc.inputs.length = 0');
  const move = async (page, fx, fy) => {
    const r = await page.eval('window.__acc.pictureRect()');
    const x = r.left + r.width * fx;
    const y = r.top + r.height * fy;
    await page.mouse('mouseMoved', x, y);
    return [x, y];
  };
  const [gx, gy] = await move(guest, ...FRACTIONS.guest);
  const [hx, hy] = await move(host, ...FRACTIONS.host);
  await sleep(150);
  await guest.mouse('mousePressed', gx, gy, { button: 'left', buttons: 1, clickCount: 1 });
  await sleep(80);
  await guest.mouse('mouseReleased', gx, gy, { button: 'left', buttons: 0, clickCount: 1 });
  await sleep(80);
  await guest.mouse('mousePressed', gx, gy, { button: 'right', buttons: 2, clickCount: 1 });
  await sleep(80);
  await guest.mouse('mouseReleased', gx, gy, { button: 'right', buttons: 0, clickCount: 1 });
  await host.mouse('mousePressed', hx, hy, { button: 'left', buttons: 1, clickCount: 1 });
  await sleep(80);
  await host.mouse('mouseReleased', hx, hy, { button: 'left', buttons: 0, clickCount: 1 });
  await sleep(500);
  const inputs = await host.eval('window.__acc.inputs');
  const near = (rec, f) => Math.abs(rec.aimX - toAim(f[0])) < 1500 && Math.abs(rec.aimY - toAim(f[1])) < 1500;
  const s2 = inputs.filter((i) => i.slot === 2);
  const s1 = inputs.filter((i) => i.slot === 1);
  const s2shot = s2.find((i) => i.trigger && near(i, FRACTIONS.guest));
  check(`${phase}: guest click reached host runtime as slot 2 with the guest's aim`, Boolean(s2shot), `slot2 records=${s2.length}; shot=${JSON.stringify(s2shot ?? null)}; expected≈${toAim(FRACTIONS.guest[0])},${toAim(FRACTIONS.guest[1])}`);
  check(`${phase}: guest right-click reload reached slot 2`, s2.some((i) => i.reload), `reload records=${s2.filter((i) => i.reload).length}`);
  const s1shot = s1.find((i) => i.trigger && near(i, FRACTIONS.host));
  check(`${phase}: host input is independent (slot 1 keeps the host's aim)`, Boolean(s1shot), `slot1 records=${s1.length}; shot=${JSON.stringify(s1shot ?? null)}`);
  check(`${phase}: guest input never arrives as slot 1`, !s1.some((i) => near(i, FRACTIONS.guest) && !near(i, FRACTIONS.host)), `slot1 aims=${JSON.stringify([...new Set(s1.map((i) => `${i.aimX},${i.aimY}`))].slice(0, 4))}`);
  check(`${phase}: slot 2 never carries the host's aim`, !s2.some((i) => near(i, FRACTIONS.host) && !near(i, FRACTIONS.guest)));
}

function assertResources(label, l, expect) {
  for (const [k, max] of Object.entries(expect)) {
    check(`${label}: live ${k} == ${max}`, l[k] === max, `live=${JSON.stringify(l)}`);
  }
}

// ---- main ---------------------------------------------------------------------------------

const started = [];
const state = { server: null, browsers: [], serverLog: '' };

async function main() {
  const chromePath = findChrome();
  const clientDist = mkdtempSync(path.join(os.tmpdir(), 'hod1-client-dev-'));
  const serverEntry = path.join(root, 'server', 'dist', 'index.js');
  if (!existsSync(serverEntry)) throw new Error('server/dist/index.js missing: run `npm run build` first');

  log(`evidence dir: ${outDir}`);
  log('building client with the dev-identity fallback (VITE_HOD1_DEV=1) into a temp dir (not the real dist)');
  const viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
  await runNode([viteBin, 'build', '--outDir', clientDist, '--emptyOutDir', '--logLevel', 'warn'], path.join(root, 'client'), cleanEnv({ VITE_HOD1_DEV: '1' }));

  const port = await freePort();
  log(`server on 127.0.0.1:${port} (INSECURE dev mode, loopback only)`);
  const server = spawn(process.execPath, [serverEntry], {
    cwd: path.join(root, 'server'),
    env: cleanEnv({ HOD1_DEV: '1', HOST: '127.0.0.1', PORT: String(port), HOD1_STATIC_DIR: clientDist }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.server = server;
  server.stdout.on('data', (d) => (state.serverLog += d));
  server.stderr.on('data', (d) => (state.serverLog += d));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/`)).ok, 15000, 'server to serve the client');

  const instance = `acc-${Math.random().toString(36).slice(2, 8)}`;
  const base = `http://127.0.0.1:${port}/`;
  const urlFor = (user, name) => `${base}?user=${user}&name=${name}&instance=${instance}`;

  const hostBrowser = new Browser('host', chromePath);
  state.browsers.push(hostBrowser);
  const host = await hostBrowser.connect();
  // Start the second installed-Chrome process only after the first has finished
  // startup. On Windows, simultaneous first-run headless startups can both exit
  // before exposing their DevTools page targets.
  const guestBrowser = new Browser('guest', chromePath);
  state.browsers.push(guestBrowser);
  const guest = await guestBrowser.connect();
  log(`initial two Chrome processes: ${hostBrowser.version} (pid ${hostBrowser.proc.pid}), ${guestBrowser.version} (pid ${guestBrowser.proc.pid})`);
  // -- host starts the fixture ---------------------------------------------------------------
  await host.goto(urlFor('alice', 'Alice'));
  const hasCodecs = await host.eval(`typeof VideoEncoder === 'function' && typeof AudioEncoder === 'function' && typeof VideoDecoder === 'function'`);
  check('Chrome exposes WebCodecs on the Activity origin', hasCodecs);
  await until(() => host.clickButton('Host: TEST FIXTURE - not the game'), 15000, 'fixture host button');
  await until(async () => (await ui(host)).role === 'Host · Player 1', 15000, 'host badge');
  await until(() => host.eval('window.__acc.watchRuntime()'), 10000, 'host runtime');
  await until(async () => num((await ui(host)).stats, /encode\s+\S+\s+(\d+) fps/) > 5, 15000, 'host encoder running above 5 fps');
  const hostUi = await ui(host);
  check('host: role Host, slot 1, runtime labelled TEST FIXTURE', hostUi.role === 'Host · Player 1' && hostUi.stats.includes('TEST FIXTURE - not the game'), `${hostUi.role}; ${hostUi.stats.split('\n')[0]}`);
  check('host: encoding at nonzero fps', num(hostUi.stats, /\s(\d+) fps/) > 5, hostUi.stats.split('\n')[1] ?? '');

  // -- guest joins -----------------------------------------------------------------------------
  await guest.goto(urlFor('bob', 'Bob'));
  await until(() => guest.clickButton('Join without a runtime'), 15000, 'guest join button');
  await until(async () => (await ui(guest)).role === 'Guest · Player 2', 15000, 'guest badge');
  await until(async () => (await sampleVideo(guest, 400, 100)).samples > 0, 15000, 'first decoded guest frame');
  const rosterG = (await ui(guest)).roster.join(' / ');
  check('guest: role Guest, slot 2', (await ui(guest)).role === 'Guest · Player 2', rosterG);
  check('roster lists Alice Host·P1 (fixture) and Bob Guest·P2', /Alice.*Host · P1/.test(rosterG) && /Bob.*Guest · P2/.test(rosterG), rosterG);
  await sleep(1500);
  await host.screenshot('01-host-initial.png');
  await guest.screenshot('02-guest-initial.png');

  await assertGuestStream(guest, 'initial');
  await assertInputs(host, guest, 'initial');
  const baseline = { host: await live(host), guest: await live(guest) };
  assertResources('baseline host', baseline.host, { VideoEncoder: 1, AudioContext: 1, WebSocket: 1, VideoDecoder: 0 });
  assertResources('baseline guest', baseline.guest, { VideoDecoder: 1, AudioContext: 1, WebSocket: 1, VideoEncoder: 0 });

  // -- a held input with direct promotion into slot 2 -----------------------------------------
  const promotedBrowser = new Browser('promoted', chromePath);
  state.browsers.push(promotedBrowser);
  const promoted = await promotedBrowser.connect();
  await promoted.goto(urlFor('carol', 'Carol'));
  await until(() => promoted.clickButton('Join without a runtime'), 15000, 'spectator join button');
  await until(async () => (await ui(promoted)).role === 'Spectator', 15000, 'third client spectator role');
  check('third client starts as spectator while slot 2 is occupied', (await ui(promoted)).role === 'Spectator');

  log('--- guest departure while holding trigger: promote spectator directly into slot 2');
  await host.eval('window.__acc.watchRuntime(); window.__acc.inputs.length = 0');
  const heldRect = await guest.eval('window.__acc.pictureRect()');
  const heldX = heldRect.left + heldRect.width * 0.25;
  const heldY = heldRect.top + heldRect.height * 0.75;
  await guest.mouse('mouseMoved', heldX, heldY);
  await guest.mouse('mousePressed', heldX, heldY, { button: 'left', buttons: 1, clickCount: 1 });
  await until(async () => (await host.eval('window.__acc.inputs')).some((i) => i.slot === 2 && i.trigger), 3000, 'held guest trigger before departure');
  await guest.goto('about:blank');
  await until(async () => (await ui(promoted)).role === 'Guest · Player 2', 5000, 'spectator promoted to slot 2');
  await until(async () => (await host.eval('window.__acc.inputs')).some((i) => i.slot === 2 && !i.trigger), 3000, 'host to neutralize slot 2 after owner changes');
  check('slot-2 owner change releases departed guest trigger', true, 'host received neutral slot 2 input while Carol was promoted');
  await promoted.goto('about:blank');
  await guest.goto(urlFor('bob', 'Bob'));
  await until(() => guest.clickButton('Join without a runtime'), 15000, 'guest rejoin button after slot promotion');
  await until(async () => (await ui(guest)).role === 'Guest · Player 2', 15000, 'original guest regains slot 2');
  check('original guest regains slot 2 after promoted client leaves', (await ui(guest)).role === 'Guest · Player 2');

  // -- guest reconnect (socket drop, automatic) ------------------------------------------------
  log('--- guest reconnect: dropping the guest WebSocket (simulated network failure)');
  const gCreated0 = await guest.eval('window.__acc.createdCounts()');
  await host.eval('window.__acc.watchRuntime(); window.__acc.inputs.length = 0');
  const dropped = await guest.eval('window.__acc.dropWs()');
  check('guest: socket was open and dropped', dropped === 1, `dropped=${dropped}`);
  await until(async () => (await guest.eval('window.__acc.objs.WebSocket.length')) > gCreated0.WebSocket, 15000, 'guest new socket');
  await until(async () => { const u = await ui(guest); return u.status === 'connected' && u.role === 'Guest · Player 2'; }, 20000, 'guest reconnected as slot 2');
  check('guest reconnect: back as Guest · Player 2', true, 'status=connected');
  await sleep(1500);
  await assertGuestStream(guest, 'after guest socket reconnect');
  await assertInputs(host, guest, 'after guest socket reconnect');
  assertResources('after guest socket reconnect, guest', await live(guest), { VideoDecoder: 1, AudioContext: 1, WebSocket: 1 });
  assertResources('after guest socket reconnect, host', await live(host), { VideoEncoder: 1, AudioContext: 1, WebSocket: 1 });
  const rosterAfterGuest = (await ui(host)).roster;
  check('server roster still 2 members (no duplicate guest)', rosterAfterGuest.length === 2, rosterAfterGuest.join(' / '));
  await guest.screenshot('03-guest-after-socket-reconnect.png');

  // -- guest reconnect (page reload, rejoin) ---------------------------------------------------
  log('--- guest reconnect: reloading the guest page and rejoining');
  await guest.goto(urlFor('bob', 'Bob'));
  await until(() => guest.clickButton('Join without a runtime'), 15000, 'guest join button after reload');
  await until(async () => (await ui(guest)).role === 'Guest · Player 2', 20000, 'guest badge after reload');
  await until(async () => (await sampleVideo(guest, 400, 100)).samples > 0, 15000, 'decoded frame after reload');
  await sleep(1500);
  await assertGuestStream(guest, 'after guest page reload');
  await assertInputs(host, guest, 'after guest page reload');
  assertResources('after guest reload, guest', await live(guest), { VideoDecoder: 1, AudioContext: 1, WebSocket: 1 });
  assertResources('after guest reload, host', await live(host), { VideoEncoder: 1, AudioContext: 1, WebSocket: 1 });
  check('server roster still 2 members after guest reload', (await ui(host)).roster.length === 2, (await ui(host)).roster.join(' / '));

  // -- host reconnect (socket drop) ------------------------------------------------------------
  log('--- host reconnect: dropping the host WebSocket');
  const gCreated1 = await guest.eval('window.__acc.createdCounts()');
  const hCreated1 = await host.eval('window.__acc.createdCounts()');
  await host.eval('window.__acc.inputs.length = 0');
  const hdropped = await host.eval('window.__acc.dropWs()');
  check('host: socket was open and dropped', hdropped === 1, `dropped=${hdropped}`);
  const gap = [];
  const gapEnd = Date.now() + 4000;
  while (Date.now() < gapEnd) {
    const u = await ui(guest);
    gap.push(`${u.role}|${u.status}|${u.overlay.slice(0, 40)}`);
    await sleep(200);
  }
  log(`guest UI during/after the host drop (distinct): ${JSON.stringify([...new Set(gap)])}`);
  await until(async () => { const u = await ui(host); return u.status === 'connected' && u.role === 'Host · Player 1'; }, 20000, 'host reconnected as host');
  check('host reconnect: host re-elected as Host · Player 1', true);
  await until(async () => (await guest.eval('window.__acc.createdCounts()')).VideoDecoder > gCreated1.VideoDecoder || true, 1000, 'noop');
  await sleep(2000);
  const gCreated2 = await guest.eval('window.__acc.createdCounts()');
  const hCreated2 = await host.eval('window.__acc.createdCounts()');
  log(`objects created during host drop: guest ${JSON.stringify(Object.fromEntries(Object.keys(gCreated2).map((k) => [k, gCreated2[k] - gCreated1[k]])))}, host ${JSON.stringify(Object.fromEntries(Object.keys(hCreated2).map((k) => [k, hCreated2[k] - hCreated1[k]])))}`);
  await assertGuestStream(guest, 'after host socket reconnect');
  await assertInputs(host, guest, 'after host socket reconnect');
  const gRole = (await ui(guest)).role;
  check('guest keeps Guest · Player 2 across the host reconnect', gRole === 'Guest · Player 2', gRole);
  assertResources('after host socket reconnect, guest (decoders reset, none leaked)', await live(guest), { VideoDecoder: 1, AudioContext: 1, WebSocket: 1 });
  assertResources('after host socket reconnect, host (no duplicate encoders)', await live(host), { VideoEncoder: 1, AudioContext: 1, WebSocket: 1 });
  const audioDecLive = (await live(guest)).AudioDecoder;
  check('after host socket reconnect: at most one live AudioDecoder / AudioEncoder', audioDecLive <= 1 && (await live(host)).AudioEncoder <= 1, `guest AudioDecoder=${audioDecLive}, host AudioEncoder=${(await live(host)).AudioEncoder}`);
  await guest.screenshot('04-guest-after-host-socket-reconnect.png');
  await host.screenshot('05-host-after-host-socket-reconnect.png');

  // -- host reconnect (page reload, re-host) ---------------------------------------------------
  log('--- host reconnect: reloading the host page and hosting again');
  await host.goto(urlFor('alice', 'Alice'));
  await until(() => host.clickButton('Host: TEST FIXTURE - not the game'), 15000, 'fixture host button after reload');
  await until(async () => (await ui(host)).role === 'Host · Player 1', 20000, 'host badge after reload');
  await until(() => host.eval('window.__acc.watchRuntime()'), 10000, 'host runtime after reload');
  await sleep(2500);
  await assertGuestStream(guest, 'after host page reload');
  await assertInputs(host, guest, 'after host page reload');
  assertResources('after host reload, guest', await live(guest), { VideoDecoder: 1, AudioContext: 1, WebSocket: 1 });
  assertResources('after host reload, host', await live(host), { VideoEncoder: 1, AudioContext: 1, WebSocket: 1 });
  check('guest keeps Guest · Player 2 across the host reload', (await ui(guest)).role === 'Guest · Player 2', (await ui(guest)).role);
  await guest.screenshot('06-guest-after-host-reload.png');

  // -- console health --------------------------------------------------------------------------
  for (const p of [host, guest]) {
    check(`${p.label}: no uncaught page exceptions`, p.exceptions.length === 0, p.exceptions.slice(0, 3).join(' || '));
    const errs = p.console.filter((c) => c.type === 'error');
    check(`${p.label}: no console.error output`, errs.length === 0, errs.slice(0, 3).map((e) => e.text).join(' || '));
  }
  const finalLogs = { host: (await ui(host)).log, guest: (await ui(guest)).log };
  writeFileSync(path.join(outDir, 'final-ui-logs.json'), JSON.stringify(finalLogs, null, 2));
  rmSync(clientDist, { recursive: true, force: true });
}

let crashed = null;
try {
  await main();
} catch (error) {
  crashed = error;
  check('harness ran to completion', false, error.message);
  for (const b of state.browsers) {
    try {
      await b.page?.screenshot(`failure-${b.label}.png`);
      writeFileSync(path.join(outDir, `failure-${b.label}-ui.json`), JSON.stringify(await ui(b.page), null, 2));
    } catch {
      /* best effort */
    }
  }
} finally {
  for (const b of state.browsers) await b.stop();
  if (state.server) {
    state.server.kill();
    await Promise.race([new Promise((r) => state.server.once('exit', r)), sleep(5000)]);
  }
}

// Server log: keep only warning/error-ish lines, without identifiers beyond dev names.
const serverLines = state.serverLog.split('\n').filter((l) => /warn|error|INSECURE|listening/i.test(l)).slice(0, 40);
const failed = results.filter((r) => !r.pass);
const summary = {
  kind: 'TEST FIXTURE transport acceptance (not the game, not Discord)',
  when: new Date().toISOString(),
  chrome: state.browsers.map((b) => b.version),
  passed: results.length - failed.length,
  failed: failed.length,
  results,
  serverLogFiltered: serverLines,
  crashed: crashed ? crashed.message : null,
};
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
writeFileSync(path.join(outDir, 'run.log'), logLines.join('\n') + '\n');
console.log(`\n${summary.passed} passed, ${summary.failed} failed. Evidence: ${outDir}`);
process.exit(failed.length === 0 ? 0 : 1);
