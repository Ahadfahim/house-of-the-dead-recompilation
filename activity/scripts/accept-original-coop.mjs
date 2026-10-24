// Two-client browser acceptance for the Activity shell with the genuine Original HOD1 runtime
// (THOTD.EXE + GAMEBIOS.DLL on berrry-wine).
//
//   npm run build             # produces server/dist
//   npm run accept:original   # [-- --game <HOD1 folder>] [--runtime-dist <dir>] [--out <evidence dir>] [--headed]
//   npm run accept:original -- --hosted --game-pack <private prepared pack> [--scenario replaced-host|cache-corruption|failed-host]
//
// Proves the complete end-to-end co-op loop through two separate Chrome processes:
//   1. Hosted mode uses normal Play; local-folder mode remains a separate diagnostic.
//   2. Guest joins over WebSocket as Player 2 and receives genuine H.264/VP8 video + Opus audio.
//   3. Host navigates Title -> Main Menu -> Arcade using only outer #viewport mouse movements/clicks.
//   4. Guest joins Arcade as Player 2, fires, reloads (right-click), and pauses/unpauses (Enter)
//      using only outer #viewport mouse/keyboard events over the live WebSocket relay.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '..');
const require = createRequire(path.join(root, 'package.json'));
const WebSocket = require('ws');

// ---- options ------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const headed = argv.includes('--headed');
const hostedMode = argv.includes('--hosted');
const scenario = opt('scenario', 'coop');
if (!['coop', 'replaced-host', 'cache-corruption', 'failed-host'].includes(scenario) || (scenario !== 'coop' && !hostedMode)) {
  throw new Error('--scenario must be coop, or replaced-host/cache-corruption/failed-host with --hosted');
}

const defaultOutDir = path.join(os.tmpdir(), `hod1-original-coop-${Date.now()}`);
const outDir = path.resolve(opt('out', defaultOutDir));
if (existsSync(outDir)) throw new Error('Evidence directory must be new; use a unique --out path');
mkdirSync(outDir, { recursive: true });

function findGameDir() {
  const candidates = [
    opt('game', ''),
    process.env.HOD1_GAME_DIR ?? '',
    'C:/#Generals/game-porting-toolkit/recovered/original-hod1-static-audit-20261023/payload/app',
  ];
  const found = candidates.find((c) => c !== '' && existsSync(path.join(c, 'THOTD.EXE')) && existsSync(path.join(c, 'GAMEBIOS.DLL')));
  if (found === undefined) {
    throw new Error('Original HOD1 folder with THOTD.EXE + GAMEBIOS.DLL not found; pass --game <path> or set HOD1_GAME_DIR');
  }
  return path.resolve(found);
}

function findRuntimeDist() {
  const candidates = [
    opt('runtime-dist', ''),
    process.env.HOD1_RUNTIME_DIST ?? '',
    path.join(repoRoot, 'runtime', 'dist'),
    'C:/Users/Ahad/hod1-work/runtime/runtime/dist',
  ];
  const found = candidates.find(
    (c) => c !== '' && existsSync(path.join(c, 'berrry', 'index.html')) && existsSync(path.join(c, 'hod1', 'index.js')),
  );
  if (found === undefined) {
    throw new Error(
      'Staged runtime/dist (berrry/index.html + hod1/index.js) not found; run `bash scripts/build-runtime.sh` or pass --runtime-dist <dir>',
    );
  }
  return path.resolve(found);
}

function findGamePack() {
  const pack = opt('game-pack', process.env.HOD1_GAME_PACK_DIR ?? '');
  if (!pack || !existsSync(path.join(pack, 'manifest.json')) || !existsSync(path.join(pack, 'files'))) {
    throw new Error('--hosted needs --game-pack <private prepared pack> or HOD1_GAME_PACK_DIR');
  }
  return path.resolve(pack);
}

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

// ---- palettes for title screen verification (read locally, never copied) ------------------

function loadPalettes(gameDir) {
  const palettes = {};
  for (const name of readdirSync(gameDir)) {
    if (!/\.pal$/i.test(name)) continue;
    const b = readFileSync(path.join(gameDir, name));
    if (b.length !== 1024) continue;
    const rgb = [];
    const bgr = [];
    for (let i = 0; i < 256; i++) {
      rgb.push([b[i * 4], b[i * 4 + 1], b[i * 4 + 2]]);
      bgr.push([b[i * 4 + 2], b[i * 4 + 1], b[i * 4]]);
    }
    palettes[name.toUpperCase()] = { rgb, bgr };
  }
  return palettes;
}

function coverage(hist, pal, tol = 4) {
  let hit = 0;
  let total = 0;
  for (const [color, count] of hist) {
    const r = (color >> 16) & 255;
    const g = (color >> 8) & 255;
    const b = color & 255;
    total += count;
    if (pal.some(([pr, pg, pb]) => Math.abs(pr - r) <= tol && Math.abs(pg - g) <= tol && Math.abs(pb - b) <= tol)) {
      hit += count;
    }
  }
  return total ? hit / total : 0;
}

function bestPalette(palettes, hist) {
  let best = { name: null, order: null, coverage: 0 };
  for (const [name, p] of Object.entries(palettes)) {
    for (const order of ['rgb', 'bgr']) {
      const c = coverage(hist, p[order]);
      if (c > best.coverage) best = { name, order, coverage: c };
    }
  }
  return best;
}

// ---- small helpers ------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fileHash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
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
async function until(fn, timeoutMs, what, stepMs = 150) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      last = undefined;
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
    this.console = [];
    this.exceptions = [];
    this.network = new Map();
    this.fileChoosers = [];
    this.pausedRequests = [];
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
      } else if (msg.method === 'Page.fileChooserOpened') {
        this.fileChoosers.push({ mode: msg.params.mode });
      } else if (msg.method === 'Network.requestWillBeSent') {
        const url = new URL(msg.params.request.url);
        if (url.pathname.startsWith('/api/game-assets/')) {
          this.network.set(msg.params.requestId, { path: url.pathname, method: msg.params.request.method, bytes: 0, receivedBytes: 0, status: null });
        }
      } else if (msg.method === 'Network.responseReceived') {
        const request = this.network.get(msg.params.requestId);
        if (request) Object.assign(request, { status: msg.params.response.status, fromDiskCache: msg.params.response.fromDiskCache === true });
      } else if (msg.method === 'Network.dataReceived') {
        const request = this.network.get(msg.params.requestId);
        if (request) request.receivedBytes += msg.params.dataLength;
      } else if (msg.method === 'Network.loadingFinished') {
        const request = this.network.get(msg.params.requestId);
        if (request) Object.assign(request, { bytes: msg.params.encodedDataLength, finished: true });
      } else if (msg.method === 'Network.loadingFailed') {
        const request = this.network.get(msg.params.requestId);
        if (request) Object.assign(request, { failed: msg.params.errorText, canceled: msg.params.canceled === true });
      } else if (msg.method === 'Fetch.requestPaused') {
        if (this.failAssetRequests) void this.send('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'Failed' }).catch(() => undefined);
        else this.pausedRequests.push(msg.params);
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
  async key(type, key, code, windowsVirtualKeyCode) {
    await this.send('Input.dispatchKeyEvent', {
      type,
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
  }
  async pressEnter() {
    await this.key('keyDown', 'Enter', 'Enter', 13);
    await sleep(90);
    await this.key('keyUp', 'Enter', 'Enter', 13);
  }
  async clickButton(prefix) {
    const point = await this.eval(`(() => {
      const b = [...document.querySelectorAll('button')].find((e) => e.textContent.startsWith(${JSON.stringify(prefix)}));
      if (!b || b.disabled) return null;
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (point === null) return false;
    await this.mouse('mouseMoved', point.x, point.y);
    await this.mouse('mousePressed', point.x, point.y, { button: 'left', buttons: 1, clickCount: 1 });
    await this.mouse('mouseReleased', point.x, point.y, { button: 'left', buttons: 0, clickCount: 1 });
    return true;
  }
  async movePicture(fx0, fy0, fx1, fy1, steps = 24, stepMs = 18) {
    const r = await this.eval('window.__acc.pictureRect()');
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = r.left + r.width * (fx0 + (fx1 - fx0) * t);
      const y = r.top + r.height * (fy0 + (fy1 - fy0) * t);
      await this.mouse('mouseMoved', x, y);
      await sleep(stepMs);
    }
  }
  async clickPicture(fx, fy, button = 'left', holdMs = 140) {
    const r = await this.eval('window.__acc.pictureRect()');
    const x = r.left + r.width * fx;
    const y = r.top + r.height * fy;
    const buttons = button === 'right' ? 2 : 1;
    await this.mouse('mouseMoved', x, y);
    await sleep(60);
    await this.mouse('mousePressed', x, y, { button, buttons, clickCount: 1 });
    await sleep(holdMs);
    await this.mouse('mouseReleased', x, y, { button, buttons: 0, clickCount: 1 });
    return [x, y];
  }
  async setDirectoryInput(dirPath) {
    if (hostedMode) throw new Error('File injection is forbidden in hosted acceptance');
    const res = await this.send('Runtime.evaluate', {
      expression: 'window.__acc?.fileInput || document.querySelector(\'input[type="file"]\')',
      returnByValue: false,
    });
    if (!res.result?.objectId || res.result.subtype === 'null') return false;
    const waitChange = this.eval(`new Promise((resolve) => {
      const el = window.__acc?.fileInput || document.querySelector('input[type="file"]');
      if (!el) { resolve(0); return; }
      const done = () => resolve(el.files ? el.files.length : 0);
      el.addEventListener('change', done, { once: true });
      el.addEventListener('input', () => {
        if (el.files && el.files.length > 0) {
          el.dispatchEvent(new Event('change', { bubbles: true }));
          done();
        }
      }, { once: true });
    })`);
    await this.send('DOM.setFileInputFiles', {
      objectId: res.result.objectId,
      files: [dirPath],
    });
    const count = await waitChange;
    return Number(count) > 0;
  }
  assetRequests() {
    return [...this.network.values()].filter((r) => r.path.startsWith('/api/game-assets/v/'));
  }
  async releaseAssetResponses() {
    const pending = this.pausedRequests.splice(0);
    for (const request of pending) {
      try { await this.send('Fetch.continueResponse', { requestId: request.requestId }); }
      catch { /* An already canceled response needs no continuation. */ }
    }
    await this.send('Fetch.disable');
  }
}

class Browser {
  constructor(label, chromePath) {
    this.label = label;
    this.profile = mkdtempSync(path.join(os.tmpdir(), `hod1-orig-chrome-${label}-`));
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
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
      '--window-size=1100,820',
      ...(headed ? [] : ['--headless=new']),
      'about:blank',
    ];
    this.proc = spawn(chromePath, args, { stdio: 'ignore' });
    this.exited = false;
    this.exitStatus = null;
    this.proc.on('exit', (code, signal) => {
      this.exited = true;
      this.exitStatus = { code, signal };
    });
  }
  async connect() {
    const file = path.join(this.profile, 'DevToolsActivePort');
    const port = Number(
      await until(() => (existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0] : false), 20000, `${this.label} DevToolsActivePort`),
    );
    this.port = port;
    const target = await until(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((t) => t.type === 'page');
    }, 20000, `${this.label} page target`);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    this.page = new Page(this.label, ws);
    await this.page.send('Page.enable');
    await this.page.send('DOM.enable');
    await this.page.send('Runtime.enable');
    await this.page.send('Network.enable');
    await this.page.send('Page.setInterceptFileChooserDialog', { enabled: true });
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
  // Force pickGameFolder() to use the DOM <input type="file" webkitdirectory> fallback (matching
  // a cross-origin Discord Activity iframe) so CDP DOM.setFileInputFiles can populate the local
  // game directory without opening a native OS dialog.
  if (!${JSON.stringify(hostedMode)}) {
    try { delete Window.prototype.showDirectoryPicker; } catch (_) {}
    try { window.showDirectoryPicker = undefined; } catch (_) {}
  }

  const acc = (window.__acc = {
    objs: {},
    audio: { windows: 0, active: 0, peak: 0, sumSq: 0, n: 0 },
    hostAudio: { windows: 0, active: 0, peak: 0, sumSq: 0, n: 0 },
    inputs: [],
    fileInput: null,
  });
  const origInputClick = HTMLInputElement.prototype.click;
  acc.pickerCalls = 0;
  HTMLInputElement.prototype.click = function (...args) {
    if (this.type === 'file') {
      acc.pickerCalls++;
      acc.fileInput = this;
      if (!${JSON.stringify(hostedMode)}) return;
    }
    return origInputClick.apply(this, args);
  };
  if (typeof window.showDirectoryPicker === 'function') {
    const originalPicker = window.showDirectoryPicker.bind(window);
    window.showDirectoryPicker = (...args) => { acc.pickerCalls++; return originalPicker(...args); };
  }
  acc.downloadProgressObserved = false;
  new MutationObserver(() => {
    if (document.querySelector('#overlay progress')) acc.downloadProgressObserved = true;
  }).observe(document, { childList: true, subtree: true });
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
  acc.dropWs = () => {
    const open = acc.objs.WebSocket.filter((w) => w.readyState === 1);
    open.forEach((w) => w.close(4000, 'acceptance: simulated network drop'));
    return open.length;
  };
  // Opt-in runtime provenance reporting, before the iframe's host boot runs.
  if (location.pathname.includes('/runtime/berrry/')) {
    const url = new URL(location.href);
    url.searchParams.set('perf-stream', '');
    history.replaceState(null, '', url);
  }
  acc.readIdentity = async () => {
    const win = document.querySelector('iframe[title="The House of the Dead runtime"]')?.contentWindow;
    const wine = win?.wineShell?.runningApps?.[0]?.wine;
    if (!wine?._exeBytes) return null;
    const digest = await crypto.subtle.digest('SHA-256', wine._exeBytes);
    return {
      exe: { bytes: wine._exeBytes.byteLength, sha256: [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('') },
      wasm: win.WINE_WASM_IDENTITY ?? null,
      build: win.WINE_BUILD ?? null,
      builtinDlls: win.document.getElementById('log')?.textContent?.includes('Built-in DLL handlers: comctl32.dll') ?? false,
    };
  };

  // Tap Guest playback AudioWorkletNode -> destination AND Host runtime audioNode -> capture worklet.
  const guestTaps = [];
  const hostTaps = [];
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = connect.call(this, dest, ...rest);
    try {
      if (dest instanceof AudioDestinationNode && this instanceof AudioWorkletNode) {
        const an = this.context.createAnalyser();
        an.fftSize = 2048;
        connect.call(this, an);
        guestTaps.push(an);
      } else if (dest instanceof AudioWorkletNode && !(this instanceof AudioWorkletNode)) {
        const an = this.context.createAnalyser();
        an.fftSize = 2048;
        connect.call(this, an);
        hostTaps.push(an);
      }
    } catch (_) {}
    return r;
  };
  const buf = new Float32Array(2048);
  const sampleTaps = (taps, target) => {
    for (const an of taps) {
      an.getFloatTimeDomainData(buf);
      let peak = 0, sq = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = Math.abs(buf[i]);
        if (v > peak) peak = v;
        sq += v * v;
      }
      target.windows++;
      target.n += buf.length;
      target.sumSq += sq;
      if (peak > target.peak) target.peak = peak;
      if (peak > 0.005) target.active++;
    }
  };
  setInterval(() => {
    sampleTaps(guestTaps, acc.audio);
    sampleTaps(hostTaps, acc.hostAudio);
  }, 30);
  acc.audioReset = () => {
    Object.assign(acc.audio, { windows: 0, active: 0, peak: 0, sumSq: 0, n: 0 });
    Object.assign(acc.hostAudio, { windows: 0, active: 0, peak: 0, sumSq: 0, n: 0 });
  };
  acc.audioRead = () => ({
    ...acc.audio,
    rms: acc.audio.n ? Math.sqrt(acc.audio.sumSq / acc.audio.n) : 0,
    taps: guestTaps.length,
    hostPeak: acc.hostAudio.peak,
    hostActive: acc.hostAudio.active,
    hostTaps: hostTaps.length,
  });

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

  acc.frameHistogram = () => {
    const c = document.querySelector('#viewport canvas');
    if (!c || !c.width) return null;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const hist = new Map();
    let nonBlack = 0;
    for (let i = 0; i < d.length; i += 4) {
      const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
      if (v !== 0) nonBlack++;
      hist.set(v, (hist.get(v) || 0) + 1);
    }
    return {
      hist: [...hist],
      nonBlack: nonBlack / (d.length / 4),
      colors: hist.size,
      focus: document.activeElement ? document.activeElement.tagName : null,
    };
  };

  acc.watchRuntime = () => {
    const rt = window.__hod1 && window.__hod1.runtime;
    if (!rt) return false;
    if (!rt.__watched) {
      const orig = rt.setInput.bind(rt);
      rt.setInput = (slot, inp) => {
        acc.inputs.push({ slot, aimX: inp.aimX, aimY: inp.aimY, trigger: inp.trigger, reload: inp.reload, start: inp.start });
        return orig(slot, inp);
      };
      rt.__watched = true;
    }
    return true;
  };

  // Read-only guest memory inspection of the host's runtime iframe for gameplay assertions.
  acc.readGuestState = () => {
    const frame = document.querySelector('iframe[title="The House of the Dead runtime"]');
    const win = frame && frame.contentWindow;
    const app = (win?.wineShell?.runningApps || [])[0];
    const wine = app?.wine;
    if (!wine?.memory || !win?.RegionMap) return null;
    const dv = new DataView(wine.memory.buffer);
    const wa = (va) => win.RegionMap.GUEST_BASE + va - 0x400000;
    const i32 = (va) => dv.getInt32(wa(va), true);
    const u8 = (va) => dv.getUint8(wa(va));
    const i16 = (va) => dv.getInt16(wa(va), true);
    const vfs = wine._helpCtx?.vfs;
    const disc = vfs?.cdAudioDrives?.get('d');
    return {
      cdAudio: disc
        ? {
            drive: disc.drive,
            audioTracks: disc.audioTracks?.length ?? 0,
            missingTracks: disc.missingTracks ?? [],
          }
        : null,
      audioOutput: {
        iframeContextState: win.WineAudioOutput?.getContext?.()?.state ?? null,
        hasOutputNode: Boolean(win.WineAudioOutput?.getOutputNode?.()),
        hasMediaStream: Boolean(win.WineAudioOutput?.getMediaStream?.()),
      },
      gamebios: {
        gunPresent: i32(0x5cd354),
        devices: [i32(0xd5b200), i32(0xd5b204)],
        freePlayCfg: i32(0xd5b35c),
        mode: i32(0x5ced98),
        paused: i32(0x5cd358),
        players: [0, 1].map((p) => ({
          state: i32(0xd9f05c + p * 0xcc),
          life: i32(0xd9f068 + p * 0xcc),
          maxLife: i32(0xd9f06c + p * 0xcc),
          bullets: u8(0xd9f099 + p * 0xcc),
          aim: [i16(0xd9f5e0 + p * 0x1c), i16(0xd9f5e2 + p * 0x1c)],
          shotAt: [i16(0xd9f5e4 + p * 0x1c), i16(0xd9f5e6 + p * 0x1c)],
        })),
        deviceStats: win.Hod1Gamebios?.lastDevice?.stats?.() ?? null,
      },
    };
  };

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

const num = (stats, re) => {
  const m = re.exec(stats);
  return m ? Number(m[1]) : NaN;
};

async function joinGuest(page, url) {
  await page.goto(url);
  await until(async () => hostedMode ? page.clickButton('Play') :
    ((await page.clickButton('Join without a runtime')) || (await page.clickButton('Join as viewer only'))), 15000, 'guest join button');
  await until(async () => (await ui(page)).role === 'Guest · Player 2', 30000, 'guest role badge');
}

async function enterArcade(host) {
  await host.clickPicture(0.5, 0.5, 'left', 150);
  await sleep(2200);
  await host.movePicture(0.5, 0.5, 0.02, 0.02, 20, 16);
  await sleep(400);
  await host.movePicture(0.02, 0.02, 0.5, 0.46, 30, 16);
  await sleep(600);
  await host.clickPicture(0.5, 0.46, 'left', 150);
  return until(async () => {
    const gs = await host.eval('window.__acc.readGuestState()');
    return gs?.gamebios?.players?.[0]?.state === 5 && gs.gamebios.players[0].life > 0 ? gs : false;
  }, 25000, 'P1 active Arcade gameplay (players[0].state === 5 && life > 0)', 400);
}

async function checkNoPickers(page, phase) {
  const dom = await page.eval(`({ calls: window.__acc.pickerCalls, inputs: document.querySelectorAll('input[type="file"]').length })`);
  check(`${phase}: no folder chooser, file-input injection or hidden file input`,
    dom.calls === 0 && dom.inputs === 0 && page.fileChoosers.length === 0, JSON.stringify({ ...dom, nativeChoosers: page.fileChoosers.length }));
}

async function checkHostedDelivery({ host, guest, urlFor }) {
  const manifest = state.hosted.manifest;
  const hostFiles = host.assetRequests(), guestFiles = guest.assetRequests();
  state.hosted.network = { coldHost: hostFiles, coldGuest: guestFiles };
  const byPath = new Map(manifest.files.map(f => [`/api/game-assets/v/${manifest.version}/${f.path.split('/').map(encodeURIComponent).join('/')}`, f]));
  const coldComplete = hostFiles.length === manifest.files.length && new Set(hostFiles.map(r => r.path)).size === manifest.files.length && hostFiles.every(r => {
    const file = byPath.get(r.path);
    return file && r.status === 200 && r.finished && r.receivedBytes === file.size;
  });
  check('cold hosted launch downloads exactly the manifest game files in the elected host only',
    coldComplete && guestFiles.length === 0,
    `host ${hostFiles.length}/${manifest.files.length} files, ${hostFiles.reduce((sum, r) => sum + r.receivedBytes, 0)}/${manifest.totalBytes} payload bytes; guest ${guestFiles.length} files`);
  check('host displayed download progress', await host.eval('window.__acc.downloadProgressObserved') === true);
  await checkNoPickers(host, 'cold host Play');
  await checkNoPickers(guest, 'guest Play');

  // Read every persisted cache entry and hash its actual bytes; never seed or alter the cache.
  const cacheAudit = await host.eval(`(async () => {
    const names = (await caches.keys()).filter(n => n.startsWith('hod1-assets-'));
    const cache = await caches.open(${JSON.stringify(`hod1-assets-${manifest.version}`)});
    const files = [];
    for (const key of await cache.keys()) {
      const response = await cache.match(key);
      const bytes = await response.arrayBuffer();
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      // The production cache uses version/content-SHA/path keys. Inspect the
      // actual response bytes; the hash carried by the key is not trusted.
      files.push({ path: new URL(key.url).pathname.split('/').slice(3).map(decodeURIComponent).join('/'),
        size: bytes.byteLength, sha256: [...new Uint8Array(hash)].map(v => v.toString(16).padStart(2, '0')).join('') });
    }
    return { names, files };
  })()`);
  state.hosted.cache = cacheAudit;
  const cached = new Map(cacheAudit.files.map(f => [f.path, f]));
  check('browser persisted every hosted file with the exact manifest size and SHA-256',
    cached.size === manifest.files.length && manifest.files.every(f => cached.get(f.path)?.size === f.size && cached.get(f.path)?.sha256 === f.sha256),
    `${cached.size}/${manifest.files.length} verified cached files`);

  // End the guest session before the host leaves, so it is not intentionally promoted to host.
  await guest.goto('about:blank');
  await until(async () => (await ui(host)).roster.length === 1, 10000, 'guest session disposal');
  const beforeWarm = host.assetRequests().length;
  await host.goto(urlFor('alice', 'Alice', `warm-${Date.now()}`));
  await until(() => host.clickButton('Play'), 15000, 'warm relaunch normal Play');
  await until(async () => (await ui(host)).role === 'Host · Player 1' && num((await ui(host)).stats, /encode\s+\S+\s+(\d+) fps/) > 5,
    180000, 'warm hosted game boot');
  const warmIdentity = await host.eval('window.__acc.readIdentity()');
  const warmFiles = host.assetRequests().slice(beforeWarm);
  state.hosted.warm = { network: warmFiles, identity: warmIdentity, ui: await ui(host) };
  check('warm same-profile Play boots genuine HOD1 with zero game-file network requests or bytes',
    warmFiles.length === 0 && warmIdentity?.exe?.sha256 === state.identity?.exe?.sha256 &&
    warmIdentity?.wasm?.sha256 === state.identity?.wasm?.sha256,
    `file requests=${warmFiles.length}, bytes=${warmFiles.reduce((sum, r) => sum + r.receivedBytes, 0)}`);
  await checkNoPickers(host, 'warm host Play');
  const resources = await live(host);
  check('warm relaunch keeps one host stream, audio context and room connection',
    resources.VideoEncoder === 1 && resources.AudioEncoder === 1 && resources.AudioContext === 1 && resources.WebSocket === 1,
    JSON.stringify(resources));
  await host.screenshot('08-warm-hosted-relaunch.png');
}

async function checkReplacedHost({ host, guest: replacement, urlFor }) {
  log('--- replaced-host lifecycle gate: pause real asset responses, replace account, then release');
  await host.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/game-assets/v/*', requestStage: 'Response' }] });
  await host.goto(urlFor('alice', 'Alice'));
  await until(() => host.clickButton('Play'), 15000, 'original host Play');
  await until(() => host.pausedRequests.length > 0, 30000, 'actual asset response paused');
  await host.eval('window.__acc.downloadSignal = window.__hod1?.downloadAbort?.signal');
  check('original host was downloading actual game assets before account replacement',
    (await ui(host)).role === 'Host · Player 1' && host.assetRequests().length > 0);
  await host.screenshot('race01-original-download-paused.png');
  await replacement.goto(urlFor('alice', 'Alice'));
  await until(() => replacement.clickButton('Play'), 15000, 'replacement normal Play');
  await until(async () => (await ui(replacement)).role === 'Host · Player 1', 30000, 'replacement elected host');
  await until(async () => /another tab/.test((await ui(host)).status), 10000, 'old account connection closed as replaced');
  await sleep(700);
  const canceledBeforeRelease = host.assetRequests().filter(r => r.canceled).length;
  const abortedBeforeRelease = await host.eval('window.__acc.downloadSignal?.aborted === true');
  await host.releaseAssetResponses();
  await until(async () => num((await ui(replacement)).stats, /encode\s+\S+\s+(\d+) fps/) > 5,
    180000, 'replacement host boot');
  // Give an erroneous stale continuation enough time to finish and expose an encoder/iframe.
  await sleep(5000);
  const old = { ui: await ui(host), resources: await live(host),
    iframes: await host.eval('document.querySelectorAll(\'iframe[title="The House of the Dead runtime"]\').length'),
    canceledBeforeRelease, abortedBeforeRelease, network: host.assetRequests() };
  state.hosted.replacedHost = { old, replacement: { ui: await ui(replacement), resources: await live(replacement) } };
  check('replaced downloading host aborts its download before delayed responses are released', abortedBeforeRelease,
    `signal aborted=${abortedBeforeRelease}; ${canceledBeforeRelease} network requests canceled before release`);
  check('replaced downloading host never boots or encodes after delayed responses resume',
    old.resources.VideoEncoder === 0 && old.resources.AudioEncoder === 0 && old.iframes === 0 && !old.ui.stats.startsWith('HOST'),
    JSON.stringify({ resources: old.resources, iframes: old.iframes, status: old.ui.status, stats: old.ui.stats }));
  await checkNoPickers(host, 'replaced host');
  await checkNoPickers(replacement, 'replacement Play');
  await host.screenshot('race02-original-after-release.png');
  await replacement.screenshot('race03-replacement-host.png');
}

async function checkCacheCorruption({ host, urlFor }) {
  const manifest = state.hosted.manifest;
  const file = manifest.files.find(f => f.path.toUpperCase() === 'TITLE.PAL');
  if (!file) throw new Error('Cache corruption gate requires TITLE.PAL in the real manifest');
  // Intentional test-only storage fault. The profile is unique to this run, and no
  // runtime inputs, guest memory, source game files or server pack are modified.
  const corrupted = await host.eval(`(async () => {
    const cache = await caches.open(${JSON.stringify(`hod1-assets-${manifest.version}`)});
    const request = (await cache.keys()).find(r => new URL(r.url).pathname.endsWith('/TITLE.PAL'));
    if (!request) throw new Error('TITLE.PAL was not cached');
    const response = await cache.match(request);
    const bytes = new Uint8Array(await response.arrayBuffer());
    bytes[0] ^= 255;
    await cache.put(request, new Response(bytes, { headers: response.headers }));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return { size: bytes.byteLength, sha256: [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('') };
  })()`);
  check('controlled cached palette corruption keeps its original size but changes SHA-256',
    corrupted.size === file.size && corrupted.sha256 !== file.sha256, JSON.stringify(corrupted));
  const before = host.assetRequests().length;
  await host.goto(urlFor('alice', 'Alice', `corruption-${Date.now()}`));
  await until(() => host.clickButton('Play'), 15000, 'corrupted-cache normal Play');
  await until(async () => {
    const current = await ui(host);
    return num(current.stats, /encode\s+\S+\s+(\d+) fps/) > 5 || /integrity|SHA-256|corrupt/i.test(current.overlay + current.log.join(' '));
  }, 180000, 'verified recovery or explicit integrity failure');
  const loaded = await host.eval(`(async () => {
    const win = document.querySelector('iframe[title="The House of the Dead runtime"]')?.contentWindow;
    const wine = win?.wineShell?.runningApps?.[0]?.wine;
    const data = wine?._helpCtx?.vfs?.files?.get('c:\\\\title.pal')?.data;
    if (!data) return { running: Boolean(wine?.running), palette: null };
    const digest = await crypto.subtle.digest('SHA-256', data);
    return { running: Boolean(wine?.running), palette: { size: data.byteLength,
      sha256: [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('') } };
  })()`);
  const current = await ui(host);
  state.hosted.cacheCorruption = { file, corrupted, loaded, ui: current, repairRequests: host.assetRequests().slice(before) };
  const explicitFailure = !loaded.running && /integrity|SHA-256|corrupt/i.test(current.overlay + current.log.join(' '));
  check('same-size corrupt cached game data is repaired or rejected before runtime boot',
    loaded.palette?.sha256 === file.sha256 || explicitFailure,
    JSON.stringify({ expected: file.sha256, loaded, repairRequests: host.assetRequests().slice(before).length, overlay: current.overlay }));
  await checkNoPickers(host, 'corrupted-cache Play');
  await host.screenshot('corruption01-relaunch-result.png');
}

async function checkFailedHost({ host, guest: successor, urlFor }) {
  log('--- failed-host gate: fail real host asset transfers and observe room re-election');
  await host.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/game-assets/v/*', requestStage: 'Response' }] });
  await host.goto(urlFor('alice', 'Alice'));
  await until(() => host.clickButton('Play'), 15000, 'initial host normal Play');
  await until(() => host.pausedRequests.length > 0, 30000, 'initial host asset download');
  await joinGuest(successor, urlFor('bob', 'Bob'));
  check('successor joins through normal Play without downloading while still a guest', successor.assetRequests().length === 0);
  host.failAssetRequests = true;
  for (const request of host.pausedRequests.splice(0)) {
    await host.send('Fetch.failRequest', { requestId: request.requestId, errorReason: 'Failed' });
  }
  await until(async () => (await ui(successor)).role === 'Host · Player 1' &&
    num((await ui(successor)).stats, /encode\s+\S+\s+(\d+) fps/) > 5, 180000, 'successor elected and genuine runtime streaming');
  await until(async () => (await ui(host)).role === 'Guest · Player 2', 15000, 'failed original host rejoined as guest');
  const oldResources = await live(host), newResources = await live(successor);
  // Initial logo/title/menu cards are mostly static. Enter genuine gameplay
  // through the successor's ordinary viewport before measuring moving video.
  const palettes = loadPalettes(path.join(findGamePack(), 'files'));
  await until(async () => {
    const frame = await successor.eval('window.__acc.frameHistogram()');
    if (!frame) return false;
    const pal = bestPalette(palettes, frame.hist);
    return pal.name === 'TITLE.PAL' && pal.coverage >= 0.9 && frame.colors >= 100;
  }, 45000, 'successor genuine title screen');
  // The palette can be installed during the last transition frame. Match the
  // normal co-op title check's one-second observation budget before clicking.
  await sleep(1000);
  await enterArcade(successor);
  // Match the normal genuine co-op gate: CD audio and interactive play begin
  // after the opening camera sequence, not on the first joined-player frame.
  await sleep(14000);
  await host.eval('window.__acc.audioReset()');
  const receivedVideo = await sampleVideo(host, 3000, 120);
  const receivedAudio = await host.eval('window.__acc.audioRead()');
  const identity = await successor.eval('window.__acc.readIdentity()');
  const originalUi = await ui(host);
  state.hosted.failedHost = { originalUi, oldResources, successorUi: await ui(successor), newResources,
    receivedVideo, receivedAudio, identity, failedRequests: host.assetRequests(), successorRequests: successor.assetRequests() };
  check('asset transfer failure releases hosting and elects the next Play participant',
    identity?.exe?.sha256 === fileHash(path.join(findGamePack(), 'files/THOTD.EXE')) &&
    originalUi.role === 'Guest · Player 2' && oldResources.VideoEncoder === 0 && oldResources.AudioEncoder === 0 &&
    newResources.VideoEncoder === 1 && newResources.AudioEncoder === 1,
    JSON.stringify({ oldResources, newResources, originalRole: originalUi.role, identity }));
  check('failed host receives genuine successor gameplay video/audio with one room connection each',
    receivedVideo.distinct >= 6 && receivedAudio.active > 0 && receivedAudio.peak > 0.005 &&
    oldResources.WebSocket === 1 && newResources.WebSocket === 1 &&
    (await ui(successor)).roster.length === 2,
    JSON.stringify({ video: receivedVideo, audio: receivedAudio }));
  await checkNoPickers(host, 'failed host');
  await checkNoPickers(successor, 'successor Play');
  await host.screenshot('failure01-original-now-guest.png');
  await successor.screenshot('failure02-successor-host.png');
}

// ---- main ---------------------------------------------------------------------------------

const state = { server: null, browsers: [], serverLog: '', gameplay: null, identity: null, hosted: null, clientDist: null };

async function main() {
  const chromePath = findChrome();
  const runtimeDist = findRuntimeDist();
  const gamePack = hostedMode ? findGamePack() : null;
  const gameDir = gamePack ? path.join(gamePack, 'files') : findGameDir();
  const palettes = loadPalettes(gameDir);
  const clientDist = mkdtempSync(path.join(os.tmpdir(), 'hod1-client-orig-'));
  state.clientDist = clientDist;
  const serverEntry = path.join(root, 'server', 'dist', 'index.js');
  if (!existsSync(serverEntry)) throw new Error('server/dist/index.js missing: run `npm run build` first');

  log(`evidence dir: ${outDir}`);
  log(`game dir: ${gameDir}`);
  log(`runtime dist: ${runtimeDist}`);
  log('building client with the dev-identity fallback (VITE_HOD1_DEV=1) into a temp dir');
  const viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
  await runNode(
    [viteBin, 'build', '--outDir', clientDist, '--emptyOutDir', '--logLevel', 'warn'],
    path.join(root, 'client'),
    cleanEnv({ VITE_HOD1_DEV: '1', HOD1_RUNTIME_DIST: runtimeDist }),
  );

  const port = await freePort();
  log(`server on 127.0.0.1:${port} (INSECURE dev mode, loopback only)`);
  const server = spawn(process.execPath, [serverEntry], {
    cwd: path.join(root, 'server'),
    env: cleanEnv({
      HOD1_DEV: '1',
      HOST: '127.0.0.1',
      PORT: String(port),
      HOD1_STATIC_DIR: clientDist,
      HOD1_RUNTIME_DIST: runtimeDist,
      ...(gamePack ? { HOD1_GAME_PACK_DIR: gamePack } : {}),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.server = server;
  server.stdout.on('data', (d) => (state.serverLog += d));
  server.stderr.on('data', (d) => (state.serverLog += d));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, 15000, 'server healthz');

  // Verify same-origin runtime routes before launching browsers.
  const berrryHtml = await fetch(`http://127.0.0.1:${port}/runtime/berrry/index.html`);
  const hod1Js = await fetch(`http://127.0.0.1:${port}/runtime/hod1/index.js`);
  const wasmHead = await fetch(`http://127.0.0.1:${port}/runtime/berrry/build/wine-assembly.wasm`);
  check(
    'server serves /runtime/berrry/index.html, /runtime/hod1/index.js, and wine-assembly.wasm on same origin',
    berrryHtml.ok &&
      hod1Js.ok &&
      wasmHead.ok &&
      (wasmHead.headers.get('content-type') ?? '').includes('application/wasm') &&
      (hod1Js.headers.get('content-type') ?? '').includes('text/javascript'),
    `berrry=${berrryHtml.status} hod1=${hod1Js.status} wasm=${wasmHead.status} (${wasmHead.headers.get('content-type')})`,
  );

  const instance = `orig-${Math.random().toString(36).slice(2, 8)}`;
  const base = `http://127.0.0.1:${port}/`;
  const urlFor = (user, name, room = instance) => `${base}?user=${user}&name=${name}&instance=${room}`;
  if (hostedMode) {
    const response = await fetch(`${base}api/game-assets/manifest`);
    if (!response.ok) throw new Error(`Hosted manifest unavailable: HTTP ${response.status}; merge/build the hosted implementation before acceptance`);
    const manifest = await response.json();
    state.hosted = { manifest, network: {}, cache: null, warm: null };
    check('hosted manifest matches the private prepared pack',
      JSON.stringify(manifest) === JSON.stringify(JSON.parse(readFileSync(path.join(gamePack, 'manifest.json'), 'utf8'))),
      `${manifest.files?.length} files, ${manifest.totalBytes} bytes, version ${manifest.version}`);
  }

  const hostBrowser = new Browser('host', chromePath);
  state.browsers.push(hostBrowser);
  const host = await hostBrowser.connect();

  const guestBrowser = new Browser('guest', chromePath);
  state.browsers.push(guestBrowser);
  const guest = await guestBrowser.connect();
  log(`two Chrome processes: ${hostBrowser.version} (pid ${hostBrowser.proc.pid}), ${guestBrowser.version} (pid ${guestBrowser.proc.pid})`);

  if (scenario === 'replaced-host') {
    await checkReplacedHost({ host, guest, urlFor });
    return;
  }
  if (scenario === 'failed-host') {
    await checkFailedHost({ host, guest, urlFor });
    return;
  }

  // -- 1. Hosted Play or the explicitly separate local-folder diagnostic ---------------------
  await host.goto(urlFor('alice', 'Alice'));
  if (hostedMode) {
    await until(() => host.clickButton('Play'), 15000, 'normal Play button');
    await until(async () => (await ui(host)).role === 'Host · Player 1', 30000, 'host election before game load');
    if (scenario === 'coop') await joinGuest(guest, urlFor('bob', 'Bob'));
    log(`${scenario === 'coop' ? 'both clients' : 'host'} used normal Play; only elected host may download game files`);
  } else {
    await host.eval(`(() => { const details = document.querySelector('details'); if (details) details.open = true; })()`);
    await until(async () => (await host.clickButton('Host: Original The House of the Dead')) ||
      (await host.clickButton('Host from a local folder: Original The House of the Dead')), 15000, 'Original HOD1 local host button');
    await until(() => host.setDirectoryInput(gameDir), 10000, 'folder input to receive local HOD1 directory');
    log('diagnostic host folder input populated; waiting for genuine game verification and boot');
  }

  await until(async () => (await ui(host)).role === 'Host · Player 1', 180000, 'host role badge');
  await until(() => host.eval('window.__acc.watchRuntime()'), hostedMode ? 180000 : 30000, 'host runtime watcher');
  await until(async () => num((await ui(host)).stats, /encode\s+\S+\s+(\d+) fps/) > 5, 60000, 'host encoder running above 5 fps');

  const hostUi0 = await ui(host);
  check(
    'host: elected Host · Player 1 with Original The House of the Dead runtime',
    hostUi0.role === 'Host · Player 1' &&
      hostUi0.stats.includes('Original The House of the Dead (1998 PC) on berrry-wine'),
    `${hostUi0.role}; ${hostUi0.stats.split('\n')[0]}`,
  );
  if (scenario === 'cache-corruption') {
    await checkCacheCorruption({ host, urlFor });
    return;
  }

  // Wait for Title screen on Host's #viewport canvas (TITLE.PAL >= 90% coverage, >= 100 colors).
  let titleMatched = null;
  const focusTags = [];
  for (let s = 1; s <= 45; s++) {
    await sleep(1000);
    const frame = await host.eval('window.__acc.frameHistogram()');
    if (!frame) continue;
    focusTags.push(frame.focus);
    const pal = bestPalette(palettes, frame.hist);
    log(`title-wait ${s}s nonBlack=${frame.nonBlack.toFixed(3)} colors=${frame.colors} bestPal=${pal.name}:${pal.coverage.toFixed(3)}`);
    if (pal.name === 'TITLE.PAL' && pal.coverage >= 0.9 && frame.nonBlack > 0.05 && frame.colors >= 100) {
      titleMatched = { seconds: s, coverage: Number(pal.coverage.toFixed(4)), colors: frame.colors };
      break;
    }
  }
  check(
    'host: genuine THOTD.EXE reached Title screen on Activity #viewport canvas (TITLE.PAL >= 90%)',
    titleMatched !== null,
    JSON.stringify(titleMatched),
  );
  check(
    'host: hidden runtime iframe never steals focus from the outer Activity document',
    !focusTags.includes('IFRAME'),
    `focus=${JSON.stringify([...new Set(focusTags)])}`,
  );
  await host.screenshot('01-host-title-screen.png');

  // -- 2. Guest joins without a runtime and receives decoded video + audio --------------------
  if (!hostedMode) await joinGuest(guest, urlFor('bob', 'Bob'));
  await until(async () => (await sampleVideo(guest, 500, 100)).samples > 0, 15000, 'first decoded guest frame');

  const rosterText = (await ui(guest)).roster.join(' / ');
  check('guest: assigned Guest · Player 2', (await ui(guest)).role === 'Guest · Player 2', rosterText);
  check(
    'roster lists Alice Host·P1 (Original HOD1) and Bob Guest·P2',
    /Alice.*Original The House of the Dead.*Host · P1/.test(rosterText) && /Bob.*Guest · P2/.test(rosterText),
    rosterText,
  );
  await guest.screenshot('02-guest-joined-title.png');

  // -- 3. Host navigates Title -> Main Menu -> Arcade using ONLY outer #viewport mouse --------
  log('--- host outer #viewport navigation: Title -> Main Menu -> Arcade');
  await host.eval('window.__acc.audioReset()');
  await guest.eval('window.__acc.audioReset()');

  const p1Active = await enterArcade(host);
  check(
    'host outer #viewport navigation entered Arcade mode (P1 state=5, life=3, CD tracks=11, devices=[5,6])',
    p1Active.gamebios.players[0].state === 5 &&
      p1Active.gamebios.players[0].life >= 1 &&
      p1Active.cdAudio?.audioTracks === 11 &&
      p1Active.gamebios.devices[0] === 5 &&
      p1Active.gamebios.devices[1] === 6,
    JSON.stringify({
      p1: p1Active.gamebios.players[0],
      devices: p1Active.gamebios.devices,
      cdAudio: p1Active.cdAudio,
    }),
  );
  await host.screenshot('03-host-arcade-p1-active.png');

  // A joined player is initialized before the opening camera sequence ends.
  // During that sequence the game records aim but ignores fire and START.
  // Match the real-game reference proof's 14-second opening-sequence budget.
  log('waiting 14 seconds for Arcade opening sequence to finish');
  await sleep(14000);

  // -- 4. Guest joins as Player 2 over WebSocket using ONLY Guest #viewport controls ----------
  log('--- guest outer #viewport interaction: join as Player 2, aim/shoot, reload, start/pause');
  await host.eval('window.__acc.inputs.length = 0');

  // Guest left-clicks on Guest #viewport to join Arcade as Player 2.
  const p2Joined = await until(
    async () => {
      await guest.clickPicture(0.7, 0.5, 'left', 120);
      await sleep(300);
      const gs = await host.eval('window.__acc.readGuestState()');
      return gs?.gamebios?.players?.[1]?.state === 5 && gs.gamebios.players[1].life > 0 ? gs : false;
    },
    10000,
    'Guest click on #viewport to join P2 in Arcade mode (players[1].state === 5)',
    250,
  );
  check(
    'guest outer #viewport click joined Player 2 in Arcade mode over WebSocket (P2 state=5, life>0)',
    p2Joined.gamebios.players[1].state === 5 && p2Joined.gamebios.players[1].life > 0,
    JSON.stringify(p2Joined.gamebios.players[1]),
  );
  await host.screenshot('04-host-two-player-joined.png');
  await guest.screenshot('05-guest-two-player-joined.png');

  // Host aims top-left (0.25, 0.35) and shoots; Guest aims bottom-right (0.75, 0.65) and shoots.
  const beforeShots = await host.eval('window.__acc.readGuestState()');
  await host.clickPicture(0.25, 0.35, 'left', 120);
  await sleep(250);
  const afterP1 = await host.eval('window.__acc.readGuestState()');
  await guest.clickPicture(0.75, 0.65, 'left', 120);
  await sleep(350);

  const afterShots = await host.eval('window.__acc.readGuestState()');
  const p1Shot = afterShots.gamebios.players[0];
  const p2Shot = afterShots.gamebios.players[1];
  check(
    'independent 2P aim & trigger in guest memory: P1 top-left, P2 bottom-right with ammo consumed',
    p1Shot.aim[0] < 0 && p1Shot.aim[1] > 0 &&
      p2Shot.aim[0] > 0 && p2Shot.aim[1] < 0 &&
      afterP1.gamebios.players[0].bullets === beforeShots.gamebios.players[0].bullets - 1 &&
      afterP1.gamebios.players[1].bullets === beforeShots.gamebios.players[1].bullets &&
      p1Shot.bullets === afterP1.gamebios.players[0].bullets &&
      p2Shot.bullets === afterP1.gamebios.players[1].bullets - 1 &&
      JSON.stringify(afterP1.gamebios.players[1].aim) === JSON.stringify(beforeShots.gamebios.players[1].aim) &&
      JSON.stringify(p1Shot.aim) === JSON.stringify(afterP1.gamebios.players[0].aim) &&
      JSON.stringify(p1Shot.shotAt) === JSON.stringify(p1Shot.aim) && JSON.stringify(p2Shot.shotAt) === JSON.stringify(p2Shot.aim),
    JSON.stringify({ before: beforeShots.gamebios, afterP1: afterP1.gamebios, afterP2: afterShots.gamebios }),
  );

  // Guest right-clicks on Guest #viewport to reload P2 (off-screen shot in HOD1), then verify bullets restored to 6.
  await guest.clickPicture(0.75, 0.65, 'right', 140);
  await sleep(400);
  const afterReload = await host.eval('window.__acc.readGuestState()');
  const hostInputs = await host.eval('window.__acc.inputs');
  const slot2Reloaded = hostInputs.some((i) => i.slot === 2 && i.reload);
  check(
    'guest right-click on #viewport relayed slot-2 reload and refilled P2 magazine to 6',
    slot2Reloaded && p2Shot.bullets < 6 && afterReload.gamebios.players[1].bullets === 6 &&
      afterReload.gamebios.players[0].bullets === p1Shot.bullets,
    `slot2Reloaded=${slot2Reloaded} p2Bullets=${afterReload.gamebios.players[1].bullets} deviceStats=${JSON.stringify(afterReload.gamebios.deviceStats)}`,
  );
  await host.clickPicture(0.25, 0.35, 'right', 140);
  await sleep(300);
  const afterHostReload = await host.eval('window.__acc.readGuestState()');
  check('host right-click independently refills P1 magazine',
    afterReload.gamebios.players[0].bullets < 6 && afterHostReload.gamebios.players[0].bullets === 6 &&
    afterHostReload.gamebios.players[1].bullets === afterReload.gamebios.players[1].bullets,
    JSON.stringify(afterHostReload.gamebios.players));

  // Guest presses Enter on Guest #viewport to trigger Start/Pause over WebSocket.
  await guest.pressEnter();
  await sleep(350);

  const afterPause = await host.eval('window.__acc.readGuestState()');
  const hostInputsAfterStart = await host.eval('window.__acc.inputs');
  const slot2StartSent = hostInputsAfterStart.some((i) => i.slot === 2 && i.start);
  check(
    'guest Enter key on #viewport relayed slot-2 Start and opened pause menu (paused=1)',
    slot2StartSent && afterPause.gamebios.paused === 1,
    `slot2StartSent=${slot2StartSent} paused=${afterPause.gamebios.paused}`,
  );
  await host.screenshot('06-p2-start-pause.png');
  // Press Enter again to unpause so video/audio keep flowing in active play.
  await guest.pressEnter();
  await sleep(350);
  const afterResume = await host.eval('window.__acc.readGuestState()');
  check('guest second Enter resumes genuine gameplay', afterPause.gamebios.paused === 1 && afterResume.gamebios.paused === 0,
    `paused=${afterPause.gamebios.paused}->${afterResume.gamebios.paused}`);

  // -- 5. Verify Guest decoded video and audio streams from the genuine runtime ---------------
  const video = await sampleVideo(guest, 3000, 120);
  check(
    'guest displays changing decoded video from genuine HOD1 runtime',
    video.distinct >= 6 && video.minStd > 5,
    `distinct=${video.distinct}/${video.samples} minStd=${video.minStd}`,
  );

  const guestAudio = await guest.eval('window.__acc.audioRead()');
  const hostAudio = await host.eval('window.__acc.audioRead()');
  check(
    'guest received non-silent decoded game audio from genuine HOD1 runtime',
    guestAudio.taps >= 1 && guestAudio.active >= 1 && guestAudio.peak > 0.005,
    `guest: taps=${guestAudio.taps} active=${guestAudio.active}/${guestAudio.windows} peak=${guestAudio.peak.toFixed(4)} rms=${guestAudio.rms.toFixed(4)} | host: taps=${hostAudio.hostTaps} peak=${hostAudio.hostPeak.toFixed(4)}`,
  );

  const guestStatsText = (await ui(guest)).stats;
  const guestFps = num(guestStatsText, /fps (\d+)/);
  check(
    'guest decode fps >= 10 during 2P Arcade gameplay',
    guestFps >= 10,
    `fps=${guestFps}; ${guestStatsText.replace(/\n/g, ' | ')}`,
  );

  const hostLive = await live(host);
  const guestLive = await live(guest);
  check(
    'resource hygiene: 1 VideoEncoder on host, 1 VideoDecoder on guest, 1 WebSocket each',
    hostLive.VideoEncoder === 1 &&
      hostLive.WebSocket === 1 &&
      guestLive.VideoDecoder === 1 &&
      guestLive.WebSocket === 1,
    `host=${JSON.stringify(hostLive)} guest=${JSON.stringify(guestLive)}`,
  );

  state.identity = await host.eval('window.__acc.readIdentity()');
  const expectedExe = fileHash(path.join(gameDir, 'THOTD.EXE'));
  const expectedWasm = ['wine-assembly.wasm', 'wine-assembly.compat.wasm'].map(name => fileHash(path.join(runtimeDist, 'berrry/build', name)));
  check('browser loaded the original disk EXE and the staged public WASM bytes',
    state.identity?.exe?.sha256 === expectedExe && expectedWasm.includes(state.identity?.wasm?.sha256), JSON.stringify(state.identity));
  check('HOD1 explicitly selected built-in COMCTL32 handlers', state.identity?.builtinDlls === true);

  // A transport reconnect must preserve genuine engine state and restore controls.
  const beforeReconnect = await host.eval('window.__acc.readGuestState()');
  const createdBefore = await guest.eval('window.__acc.objs.WebSocket.length');
  check('guest had one live socket to drop', await guest.eval('window.__acc.dropWs()') === 1);
  await until(async () => (await guest.eval('window.__acc.objs.WebSocket.length')) > createdBefore &&
    (await ui(guest)).status === 'connected' && (await ui(guest)).role === 'Guest · Player 2', 20000, 'guest automatic reconnect');
  await sleep(1500);
  const reconnectedVideo = await sampleVideo(guest, 1500, 120);
  await guest.eval('window.__acc.audioReset()');
  await sleep(1000);
  const reconnectedAudio = await guest.eval('window.__acc.audioRead()');
  check('guest reconnect restores genuine changing video and non-silent audio',
    reconnectedVideo.distinct >= 6 && reconnectedAudio.active > 0 && reconnectedAudio.peak > 0.005,
    JSON.stringify({ video: reconnectedVideo, audio: reconnectedAudio }));
  const reconnectShotBefore = await host.eval('window.__acc.readGuestState()');
  await guest.clickPicture(0.65, 0.45, 'left', 120);
  await sleep(300);
  const reconnectShotAfter = await host.eval('window.__acc.readGuestState()');
  check('guest reconnect preserves P2 state and independent firing',
    beforeReconnect.gamebios.players[1].state === 5 && reconnectShotAfter.gamebios.players[1].state === 5 &&
    reconnectShotAfter.gamebios.players[1].bullets === reconnectShotBefore.gamebios.players[1].bullets - 1 &&
    reconnectShotAfter.gamebios.players[0].bullets === reconnectShotBefore.gamebios.players[0].bullets,
    JSON.stringify({ before: reconnectShotBefore.gamebios.players, after: reconnectShotAfter.gamebios.players }));
  const reconnectHostLive = await live(host), reconnectGuestLive = await live(guest);
  check('guest reconnect retains two members and no duplicate streaming resources',
    (await ui(host)).roster.length === 2 && reconnectHostLive.VideoEncoder === 1 && reconnectHostLive.AudioEncoder === 1 &&
    reconnectHostLive.WebSocket === 1 && reconnectGuestLive.WebSocket === 1 && reconnectGuestLive.VideoDecoder === 1 && reconnectGuestLive.AudioDecoder === 1,
    JSON.stringify({ host: reconnectHostLive, guest: reconnectGuestLive }));

  state.gameplay = await host.eval('window.__acc.readGuestState()');
  await host.screenshot('06-host-final-arcade.png');
  await guest.screenshot('07-guest-final-arcade.png');
  if (hostedMode) await checkHostedDelivery({ host, guest, urlFor });
  for (const p of [host, guest]) {
    check(`${p.label}: no uncaught page exceptions`, p.exceptions.length === 0, p.exceptions.slice(0, 3).join(' || '));
    const errs = p.console.filter((c) => c.type === 'error');
    check(`${p.label}: no console.error output`, errs.length === 0, errs.slice(0, 3).map((e) => e.text).join(' || '));
  }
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
  if (state.clientDist && path.dirname(state.clientDist) === path.resolve(os.tmpdir()) && path.basename(state.clientDist).startsWith('hod1-client-orig-')) {
    rmSync(state.clientDist, { recursive: true, force: true });
  }
}

const serverLines = state.serverLog.split('\n').filter((l) => /warn|error|INSECURE|listening/i.test(l)).slice(0, 40);
const failed = results.filter((r) => !r.pass);
const summary = {
  kind: 'Genuine Original HOD1 (1998 PC, THOTD.EXE) two-client Activity co-op acceptance (local loopback, not Discord)',
  when: new Date().toISOString(),
  chrome: state.browsers.map((b) => b.version),
  passed: results.length - failed.length,
  failed: failed.length,
  gameplay: state.gameplay,
  identity: state.identity,
  mode: hostedMode ? 'hosted-play' : 'local-folder-diagnostic',
  scenario,
  hosted: state.hosted,
  source: {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
    status: execFileSync('git', ['status', '--short'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
  },
  results,
  serverLogFiltered: serverLines,
  crashed: crashed ? crashed.message : null,
};
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
writeFileSync(path.join(outDir, 'run.log'), logLines.join('\n') + '\n');
console.log(`\n${summary.passed} passed, ${summary.failed} failed. Evidence: ${outDir}`);
process.exit(failed.length === 0 ? 0 : 1);
