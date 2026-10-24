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
    if (titleAt !== null && s >= titleAt + 2) break;
  }

  // ---- Navigate Title -> Main Menu -> Arcade and join P2 via runtime.setInput() ----
  const gameplay = await page.evaluate(async () => {
    const rt = window.hod1Demo.runtime;
    const win = document.querySelector('iframe')?.contentWindow;
    const AIM_MAX = 0xffff;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const toAim = (v) => Math.round(Math.max(0, Math.min(1, v)) * AIM_MAX);

    const moveP1 = async (x0, y0, x1, y1, steps = 20, stepMs = 15) => {
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        rt.setInput(1, {
          aimX: toAim(x0 + (x1 - x0) * t),
          aimY: toAim(y0 + (y1 - y0) * t),
          trigger: false,
          reload: false,
          start: false,
        });
        await sleep(stepMs);
      }
    };

    const clickP1 = async (x, y) => {
      const aimX = toAim(x), aimY = toAim(y);
      rt.setInput(1, { aimX, aimY, trigger: false, reload: false, start: false });
      await sleep(80);
      rt.setInput(1, { aimX, aimY, trigger: true, reload: false, start: false });
      await sleep(150);
      rt.setInput(1, { aimX, aimY, trigger: false, reload: false, start: false });
    };

    const pulseGun = async (slot, x, y, opts = {}) => {
      const aimX = toAim(x), aimY = toAim(y);
      rt.setInput(slot, {
        aimX,
        aimY,
        trigger: Boolean(opts.trigger),
        reload: Boolean(opts.reload),
        start: Boolean(opts.start),
      });
      await sleep(80);
      rt.setInput(slot, { aimX, aimY, trigger: false, reload: false, start: false });
    };

    const readGuestState = () => {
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
        cdAudio: disc ? {
          drive: disc.drive,
          audioTracks: disc.audioTracks?.length ?? 0,
          missingTracks: disc.missingTracks ?? [],
        } : null,
        audioOutput: {
          hasAudioNode: rt.getAudioNode() !== null,
          hasMediaStream: Boolean(win.WineAudioOutput?.getMediaStream?.()),
        },
        gamebios: {
          gunPresent: i32(0x5cd354),
          devices: [i32(0xd5b200), i32(0xd5b204)],
          freePlayCfg: i32(0xd5b35c),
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

    // Click Title -> Main Menu -> Arcade using outer runtime.setInput(1, ...)
    await clickP1(0.5, 0.5);
    await sleep(2200);
    await moveP1(0.5, 0.5, 0.0, 0.0, 20, 15);
    await sleep(400);
    await moveP1(0.0, 0.0, 0.5, 0.46, 30, 15);
    await sleep(600);
    await clickP1(0.5, 0.46);

    // Wait up to 20s for P1 to enter active gameplay (state === 5, life > 0)
    let state = null;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      state = readGuestState();
      if (state?.gamebios?.players?.[0]?.state === 5 && state.gamebios.players[0].life > 0) {
        break;
      }
    }

    // Join P2 with a trigger edge via runtime.setInput(2, ...), then fire P1 and P2 shots
    if (state?.gamebios?.players?.[0]?.state === 5) {
      await pulseGun(2, 0.7, 0.5, { trigger: true });
      await sleep(350);
      await pulseGun(1, 0.3, 0.6, { trigger: true });
      await sleep(350);
      await pulseGun(2, 0.75, 0.45, { trigger: true });
      await sleep(350);
      state = readGuestState();
    }
    return state;
  });
  result.gameplay = gameplay;
  result.checks.cdAudioMounted = gameplay?.cdAudio?.audioTracks === 11;
  result.checks.audioStreamReady = Boolean(gameplay?.audioOutput?.hasAudioNode && gameplay?.audioOutput?.hasMediaStream);
  result.checks.arcadeTwoPlayerReady = Boolean(
    gameplay?.gamebios?.gunPresent === 1 &&
    gameplay?.gamebios?.devices?.[0] === 5 &&
    gameplay?.gamebios?.devices?.[1] === 6 &&
    gameplay?.gamebios?.players?.[0]?.state === 5 &&
    gameplay?.gamebios?.players?.[0]?.life > 0 &&
    gameplay?.gamebios?.players?.[1]?.state === 5 &&
    gameplay?.gamebios?.players?.[1]?.life > 0
  );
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
console.log(
  `smoke[${label}] ${result.pass ? 'PASS' : 'FAIL'} crossOriginIsolated=${result.crossOriginIsolated} ` +
  `title@${result.titleAtSeconds}s cdAudio=${result.checks.cdAudioMounted} audioStream=${result.checks.audioStreamReady} ` +
  `arcade2P=${result.checks.arcadeTwoPlayerReady} guestFps=${JSON.stringify(result.guestFps)} -> ${out}`
);
if (result.error) console.error(result.error);
process.exit(result.pass ? 0 : 1);
