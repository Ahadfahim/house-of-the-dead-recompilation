#!/usr/bin/env node
'use strict';
// Stage the static HOD1 runtime bundle (runtime/dist, gitignored):
//
//   dist/berrry/   the browser half of the patched berrry-wine tree: the page,
//                  host.js, lib/, fonts, icons, the two compiled wasm modules
//                  and upstream's MIT LICENSE, plus BUILD.json (provenance)
//   dist/hod1/     the compiled adapter (tsc already wrote it)
//   dist/demo/     runtime/demo's static page and its script
//
// Only what the page fetches is copied; no game file is ever involved.
//
//   node stage-bundle.cjs --upstream DIR --dist DIR --pin SHA --patches DIR <patch>...
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
const opt = name => {
  const i = args.indexOf(name);
  if (i < 0 || i + 1 >= args.length) throw new Error(`stage-bundle: missing ${name}`);
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const upstream = path.resolve(opt('--upstream'));
const dist = path.resolve(opt('--dist'));
const pin = opt('--pin');
const patchDir = path.resolve(opt('--patches'));
const patches = args;
const runtimeDir = path.resolve(__dirname, '..', '..');

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
let copied = 0, bytes = 0;
function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  copied++;
  bytes += fs.statSync(to).size;
}
function copyTree(fromDir, toDir, keep = () => true) {
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name), to = path.join(toDir, entry.name);
    if (entry.isDirectory()) copyTree(from, to, keep);
    else if (entry.isFile() && keep(entry.name, from)) copyFile(from, to);
  }
}

// ---- berrry ------------------------------------------------------------------
const B = path.join(dist, 'berrry');
for (const name of ['index.html', 'host.js', 'sw-coi.js', 'manifest.webmanifest', 'LICENSE']) {
  copyFile(path.join(upstream, name), path.join(B, name));
}
// host.js fetches the API table at boot to resolve ordinal imports (COMCTL32#17 etc.).
copyFile(path.join(upstream, 'src', 'api_table.json'), path.join(B, 'src', 'api_table.json'));
for (const wasm of ['wine-assembly.wasm', 'wine-assembly.compat.wasm']) {
  const from = path.join(upstream, 'build', wasm);
  if (!fs.existsSync(from)) throw new Error(`stage-bundle: ${from} is missing; the wasm build did not run`);
  copyFile(from, path.join(B, 'build', wasm));
}
// lib/ is the runtime: every script index.html loads, its workers and the
// vendored synth/crypto. Test files are not.
copyTree(path.join(upstream, 'lib'), path.join(B, 'lib'), name => !/\.test\.js$/.test(name));
// Fonts exactly as upstream's deploy ships them (tools/deploy-berrry.js
// collectFonts): bitmap strikes, webfonts, the manifest and fonts/subset.
// fonts/liberation and fonts/wine are vendored sources nothing fetches.
const FONT_EXT = new Set(['.fon', '.ttf', '.otf', '.woff2', '.json']);
const fontDir = path.join(upstream, 'fonts');
for (const entry of fs.readdirSync(fontDir, { withFileTypes: true })) {
  if (entry.isFile() && FONT_EXT.has(path.extname(entry.name).toLowerCase())) {
    copyFile(path.join(fontDir, entry.name), path.join(B, 'fonts', entry.name));
  }
}
copyTree(path.join(fontDir, 'subset'), path.join(B, 'fonts', 'subset'), name => /\.ttf$/i.test(name));
copyTree(path.join(upstream, 'icons'), path.join(B, 'icons'));

const build = {
  runtime: 'berrry-wine (vgrichina/berrry-wine, MIT) for the original The House of the Dead (1998 PC)',
  upstream: 'https://github.com/vgrichina/berrry-wine',
  pin,
  patches: patches.map(p => ({ file: p, sha256: sha256(path.join(patchDir, p)) })),
  wasm: Object.fromEntries(['wine-assembly.wasm', 'wine-assembly.compat.wasm']
    .map(w => [w, sha256(path.join(B, 'build', w))])),
  stagedAt: new Date().toISOString(),
};
// index.html loads build-info.js for a release identity: it versions every script URL
// (?v=...) so a cache never mixes two builds, and marks the bundle as deployed (which
// also skips upstream's local-only system files).
build.identity = 'hod1-' + pin.slice(0, 9) + '-' + crypto.createHash('sha256')
  .update(JSON.stringify({ pin, patches: build.patches, wasm: build.wasm })).digest('hex').slice(0, 12);
fs.writeFileSync(path.join(B, 'BUILD.json'), JSON.stringify(build, null, 2) + '\n');
fs.writeFileSync(path.join(B, 'build-info.js'), `window.WINE_BUILD = ${JSON.stringify(build.identity)};\n`);

// ---- demo --------------------------------------------------------------------
const demoSrc = path.join(runtimeDir, 'demo');
for (const name of ['index.html', 'demo.js']) {
  copyFile(path.join(demoSrc, name), path.join(dist, 'demo', name));
}

if (!fs.existsSync(path.join(dist, 'hod1', 'index.js'))) {
  throw new Error('stage-bundle: dist/hod1/index.js is missing; run tsc -p runtime/hod1 first');
}
console.log(`stage-bundle: ${copied} files, ${(bytes / 1048576).toFixed(1)} MB staged in ${dist}`);
console.log(`stage-bundle: wasm ${build.wasm['wine-assembly.wasm'].slice(0, 16)}..., pin ${pin.slice(0, 9)}, ${patches.length} patch(es)`);
