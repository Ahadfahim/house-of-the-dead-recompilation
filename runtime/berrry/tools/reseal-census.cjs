#!/usr/bin/env node
'use strict';
// Re-seal berrry's callback-ownership census for files the HOD1 patch series
// touched, so the upstream build gate (tools/callback-ownership-census.js)
// keeps guarding everything else.
//
// The census pins a SHA-256 per "host-file" producer and fails the build when
// one changes. Our patches edit such files (lib/apps.js registers the game),
// which changes the hash without changing any callback boundary. This tool
// updates an entry ONLY when the file is in the patched set AND the hash is
// the only field that moved. A new producer, a changed write/boundary/export
// list, or drift in an unpatched file is left alone, so the gate still fails
// and a person has to look.
//
//   node reseal-census.cjs <berrry-tree> <patched-file>...
const fs = require('fs');
const path = require('path');

const tree = path.resolve(process.argv[2] || '.');
const patched = new Set(process.argv.slice(3).map(f => f.replace(/\\/g, '/')));
const censusPath = path.join(tree, 'tools', 'callback-ownership-census.json');
const { scanSources } = require(path.join(tree, 'tools', 'callback-ownership-census.js'));

// Same source walk as the gate itself (its sourceFiles() is not exported):
// reuse it through --dump would print, so rebuild the list from the census
// entries plus the patched files, which is all this tool may change anyway.
const census = JSON.parse(fs.readFileSync(censusPath, 'utf8'));
const files = [...new Set(census.entries.map(e => e.file))].filter(f => patched.has(f));
if (!files.length) {
  console.log('reseal-census: no census-tracked file is patched; nothing to do');
  process.exit(0);
}
const sources = files.map(file => ({ file, src: fs.readFileSync(path.join(tree, file), 'utf8') }));
const current = new Map(scanSources(sources).map(e => [`${e.file}:${e.name}`, e]));
const FIELDS = ['writes', 'boundaryCalls', 'exports', 'targets', 'ownershipWrites'];
const NOTE = ' Local HOD1 runtime build (house-of-the-dead-recompilation runtime/berrry/patches): ' +
  'hash re-sealed for a patch-series edit that left every boundary field unchanged; ownership still pending.';
let resealed = 0;
for (const entry of census.entries) {
  if (!patched.has(entry.file)) continue;
  const now = current.get(`${entry.file}:${entry.name}`);
  if (!now || now.sha256 === entry.sha256) continue;
  const sameShape = FIELDS.every(f => JSON.stringify(now[f]) === JSON.stringify(entry[f]));
  if (!sameShape) {
    console.log(`reseal-census: ${entry.file}:${entry.name} changed shape; left for the gate to report`);
    continue;
  }
  entry.sha256 = now.sha256;
  if (!entry.reason.includes(NOTE)) entry.reason += NOTE;
  resealed++;
  console.log(`reseal-census: re-sealed ${entry.file}:${entry.name}`);
}
if (resealed) fs.writeFileSync(censusPath, JSON.stringify(census, null, 2) + '\n');
