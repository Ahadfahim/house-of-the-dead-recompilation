#!/usr/bin/env node
// Smoke test: the staged runtime (runtime/dist) boots the user's original HOD1 folder from a
// webkitdirectory input and reaches the title screen, in installed Chrome via playwright-core.
// No browser is downloaded; no game file is copied anywhere (the browser reads them in place).
//
//   node runtime/demo/smoke.mjs --game <HOD1 folder> [--out <evidence dir>] [--isolate]
//        [--seconds 45] [--port 8095] [--headful] [--label name]
//
// Pass criteria, all measured on the adapter's getCanvas() (the picture the Activity gets):
//   1. load() verified THOTD.EXE + GAMEBIOS.DLL and start() reported the guest running;
//   2. a non-black frame was presented;
//   3. TITLE screen: a frame whose colours are, to >= 90%, entries of the game's own
//      TITLE.PAL, TITLE.PAL is the best match among the folder's *.PAL files, and it uses
//      at least 100 colours (the SEGA logo shares TITLE.PAL but uses about 40).
// Writes PNG frames, samples.json and console.log to the evidence directory.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const value = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : d;
};
const here = path.dirname(fileURLToPath(import.meta.url));
const game = value('--game', process.env.HOD1_GAME_DIR);
if (!game || !fs.existsSync(path.join(game, 'THOTD.EXE'))) {
  console.error('smoke: pass --game <folder containing THOTD.EXE> (or HOD1_GAME_DIR)');
  process.exit(2);
}
const isolate = flag('--isolate');
const seconds = Number(value('--seconds', '45'));
const port = Number(value('--port', isolate ? '8096' : '8095'));
const label = value('--label', isolate ? 'isolated' : 'not-isolated');
const out = path.resolve(value('--out', path.join(here, '..', '..', '..', 'runtime-evidence')), label);
fs.mkdirSync(out, { recursive: true });

// ---- the game's palettes, for the title check (read locally, never copied) ----
const palettes = {};
for (const name of fs.readdirSync(game)) {
  if (!/\.pal$/i.test(name)) continue;
  const b = fs.readFileSync(path.join(game, name));
  if (b.length !== 1024) continue;
  const rgb = [], bgr = [];
  for (let i = 0; i < 256; i++) {
    rgb.push([b[i * 4], b[i * 4 + 1], b[i * 4 + 2]]);
    bgr.push([b[i * 4 + 2], b[i * 4 + 1], b[i * 4]]);
  }
  palettes[name.toUpperCase()] = { rgb, bgr };
}
function coverage(hist, pal, tol = 4) {
  let hit = 0, total = 0;
  for (const [color, count] of hist) {
    const r = (color >> 16) & 255, g = (color >> 8) & 255, b = color & 255;
    total += count;
    if (pal.some(([pr, pg, pb]) => Math.abs(pr - r) <= tol && Math.abs(pg - g) <= tol && Math.abs(pb - b) <= tol)) hit += count;
  }
  return total ? hit / total : 0;
}
function bestPalette(hist) {
  let best = { name: null, order: null, coverage: 0 };
  const all = {};
  for (const [name, p] of Object.entries(palettes)) {
    for (const order of ['rgb', 'bgr']) {
      const c = coverage(hist, p[order]);
      all[`${name}/${order}`] = Number(c.toFixed(4));
      if (c > best.coverage) best = { name, order, coverage: c };
    }
  }
  return { best, all };
}

// ---- server + browser ----------------------------------------------------------
const server = spawn(process.execPath, [path.join(here, 'serve.mjs'), '--port', String(port), ...(isolate ? ['--isolate'] : [])],
  { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  server.stdout.on('data', (d) => (String(d).includes('serve:') ? resolve() : null));
  server.on('exit', (code) => reject(new Error(`serve.mjs exited ${code}`)));
});

const consoleRows = [];
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1);
const browser = await chromium.launch({
  channel: 'chrome',
  headless: !flag('--headful'),
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const result = { label, isolate, game: path.basename(game), browser: browser.version(), pass: false, checks: {}, samples: [] };
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.on('console', (m) => consoleRows.push(`[${stamp()}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => consoleRows.push(`[${stamp()}] pageerror: ${e.stack || e}`));
  page.on('frameattached', (f) => consoleRows.push(`[${stamp()}] frame attached ${f.url()}`));
  const notFound = [];
  page.on('response', (r) => {
    if (r.status() >= 400) notFound.push(`${r.status()} ${new URL(r.url()).pathname}`);
  });
  await page.goto(`http://127.0.0.1:${port}/demo/?perf`, { waitUntil: 'load' });

  // The only way the game reaches the page: the same folder input a user clicks.
  await page.setInputFiles('#folder', game);
  const tLoad = Date.now();
  await page.waitForFunction(() => ['running', 'error'].includes(window.hod1Demo.state.phase), null, { timeout: 240_000, polling: 250 });
  const boot = await page.evaluate(() => ({ ...window.hod1Demo.state, stats: window.hod1Demo.runtime.stats() }));
  result.boot = { phase: boot.phase, error: boot.error, secondsToRunning: (Date.now() - tLoad) / 1000, statusLines: boot.statusLines.slice(-12) };
  result.checks.verifiedAndRunning = boot.phase === 'running';
  result.crossOriginIsolated = boot.stats.crossOriginIsolated;
  if (boot.phase !== 'running') throw new Error(`runtime did not start: ${JSON.stringify(boot.error)}`);

  // Adapter contract around the patches that are not in this build yet: setInput is a
  // no-op with exactly one console warning until hod1Input exists, and getAudioNode()
  // is null until WineAudioOutput exists. With those patches applied the checks flip.
  const contract = await page.evaluate(() => {
    const rt = window.hod1Demo.runtime;
    const win = document.querySelector('iframe')?.contentWindow;
    const hasInput = !!(win && win.hod1Input);
    const hasAudio = !!(win && win.WineAudioOutput);
    const warnings = [];
    const orig = console.warn;
    console.warn = (...a) => { warnings.push(a.join(' ')); orig.apply(console, a); };
    try {
      for (let i = 0; i < 3; i++) rt.setInput(1, { aimX: 32767, aimY: 32767, trigger: false, reload: false, start: false });
    } finally {
      console.warn = orig;
    }
    return { hasInput, hasAudio, inputWarnings: warnings.filter((w) => w.includes('[hod1] setInput')).length, audioNode: rt.getAudioNode() !== null };
  });
  result.contract = contract;
  result.checks.setInputContract = contract.hasInput ? contract.inputWarnings === 0 : contract.inputWarnings === 1;
  result.checks.audioNodeContract = contract.audioNode === contract.hasAudio;

  let titleAt = null, nonBlackAt = null, bestTitle = 0;
  const focusSamples = [];
  for (let s = 1; s <= seconds; s++) {
    await page.waitForTimeout(1000);
    const frame = await page.evaluate(() => {
      const c = window.hod1Demo.runtime.getCanvas();
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const hist = new Map();
      let nonBlack = 0;
      for (let i = 0; i < d.length; i += 4) {
        const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
        if (v !== 0) nonBlack++;
        hist.set(v, (hist.get(v) || 0) + 1);
      }
      return {
        hist: [...hist], nonBlack: nonBlack / (d.length / 4), colors: hist.size,
        stats: window.hod1Demo.runtime.stats(), focus: document.activeElement ? document.activeElement.tagName : null,
      };
    });
    const pal = bestPalette(frame.hist);
    const perf = frame.stats.perf || {};
    const sample = {
      t: s, nonBlack: Number(frame.nonBlack.toFixed(4)), colors: frame.colors,
      palette: pal.best.name, paletteCoverage: Number(pal.best.coverage.toFixed(4)),
      titleCoverage: Math.max(pal.all['TITLE.PAL/rgb'] ?? 0, pal.all['TITLE.PAL/bgr'] ?? 0),
      mirrorFps: Number(frame.stats.mirrorFps.toFixed(1)),
      guestFps: typeof perf.guestFps === 'number' ? Number(perf.guestFps.toFixed(2)) : null,
      perfFps: typeof perf.fps === 'number' ? Number(perf.fps.toFixed(1)) : null,
      running: frame.stats.running,
    };
    result.samples.push(sample);
    focusSamples.push(frame.focus);
    if (nonBlackAt === null && frame.nonBlack > 0.05) nonBlackAt = s;
    // TITLE.PAL also drives the SEGA logo (about 40 colours); the title picture uses
    // the whole palette (160+ colours), which is what tells them apart.
    const isTitle = pal.best.name === 'TITLE.PAL' && pal.best.coverage >= 0.9 && frame.nonBlack > 0.05 && frame.colors >= 100;
    if (isTitle && sample.titleCoverage > bestTitle) {
      bestTitle = sample.titleCoverage;
      titleAt = titleAt ?? s;
      const png = await page.evaluate(() => window.hod1Demo.runtime.getCanvas().toDataURL('image/png'));
      fs.writeFileSync(path.join(out, 'title.png'), Buffer.from(png.split(',')[1], 'base64'));
    }
    if (s % 5 === 0 || s === 1) {
      const png = await page.evaluate(() => window.hod1Demo.runtime.getCanvas().toDataURL('image/png'));
      fs.writeFileSync(path.join(out, `frame-${String(s).padStart(3, '0')}s.png`), Buffer.from(png.split(',')[1], 'base64'));
    }
    console.log(`smoke[${label}] ${s}s nonBlack=${sample.nonBlack} pal=${sample.palette}:${sample.paletteCoverage} guestFps=${sample.guestFps} mirror=${sample.mirrorFps}`);
  }
  await page.screenshot({ path: path.join(out, 'page.png') });
  // The invisible runtime iframe must never keep keyboard focus from the host page.
  result.focusSamples = [...new Set(focusSamples)];
  result.checks.focusStaysInHost = !focusSamples.includes('IFRAME');
  result.checks.nonBlackFrame = nonBlackAt !== null;
  result.checks.titleScreen = titleAt !== null;
  result.titleAtSeconds = titleAt;
  result.titleCoverage = bestTitle;
  result.httpErrors = [...new Set(notFound)];
  const fpsVals = result.samples.map((x) => x.guestFps).filter((v) => typeof v === 'number' && v > 0);
  result.guestFps = fpsVals.length
    ? { median: fpsVals.sort((a, b) => a - b)[Math.floor(fpsVals.length / 2)], min: Math.min(...fpsVals), max: Math.max(...fpsVals) }
    : null;
  result.pass = Object.values(result.checks).every(Boolean);

  // Release check: stop() must drop the runtime frame.
  await page.evaluate(() => window.hod1Demo.runtime.stop());
  result.checks.stopReleasesFrame = (await page.locator('iframe').count()) === 0;
  result.pass = result.pass && result.checks.stopReleasesFrame;
} catch (error) {
  result.error = String(error && error.stack || error);
} finally {
  fs.writeFileSync(path.join(out, 'samples.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(out, 'console.log'), consoleRows.join('\n'));
  await browser.close();
  server.kill();
}
console.log(`smoke[${label}] ${result.pass ? 'PASS' : 'FAIL'} crossOriginIsolated=${result.crossOriginIsolated} title@${result.titleAtSeconds}s ` +
  `guestFps=${JSON.stringify(result.guestFps)} -> ${out}`);
if (result.error) console.error(result.error);
process.exit(result.pass ? 0 : 1);
