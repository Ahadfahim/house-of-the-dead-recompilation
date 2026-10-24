#!/usr/bin/env node
// Generate the private hosted game pack the Activity server serves (HOD1_GAME_PACK_DIR).
//
//   node scripts/prepare-game-assets.mjs --source <folder holding THOTD.EXE> --out <pack dir>
//
// The pack is <out>/manifest.json + <out>/files/<relative paths>. It must live OUTSIDE this
// repository (it holds proprietary game data); the script refuses an output inside the work
// tree. Only game files are listed: the DxWnd wrapper, setup/config tools (every .EXE except
// THOTD.EXE), dotfiles and Thumbs.db/desktop.ini are skipped. Symlinks are skipped. Nothing is
// ever deleted: re-running over an existing pack overwrites same-named files and rewrites the
// manifest; files that are no longer listed stay on disk but are not served.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Keep in sync with activity/shared/src/assets.ts (the server re-validates every manifest it loads).
const SEGMENT = /^[A-Za-z0-9_()+\- ][A-Za-z0-9_.()+\- ]*$/;
const REQUIRED = ['THOTD.EXE', 'GAMEBIOS.DLL'];
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error('usage: node scripts/prepare-game-assets.mjs --source <game folder> --out <pack dir>');
  console.error('       (--source may also come from HOD1_GAME_SOURCE_DIR)');
  process.exit(message ? 2 : 0);
}

function parseArgs(argv) {
  const args = { source: process.env.HOD1_GAME_SOURCE_DIR ?? '', out: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source') args.source = argv[++i] ?? '';
    else if (a === '--out') args.out = argv[++i] ?? '';
    else if (a === '--help' || a === '-h') usage();
    else usage(`unknown argument ${a}`);
  }
  if (!args.source) usage('--source is required');
  if (!args.out) usage('--out is required');
  return args;
}

const lower = (s) => s.toLowerCase();

function insideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Returns true when a relative path (array of segments) belongs in the pack. */
function wanted(segments) {
  const name = lower(segments[segments.length - 1]);
  if (name.startsWith('.') || name === 'thumbs.db' || name === 'desktop.ini') return false;
  if (segments.slice(0, -1).some((s) => lower(s) === 'dxwnd')) return false;
  if (name.endsWith('.exe') && !(segments.length === 1 && name === 'thotd.exe')) return false;
  return true;
}

function walk(root) {
  const out = [];
  const skipped = [];
  const visit = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const segments = [...prefix, entry.name];
      if (entry.isSymbolicLink()) {
        skipped.push(`${segments.join('/')} (symlink)`);
      } else if (entry.isDirectory()) {
        if (lower(entry.name) === 'dxwnd') continue;
        visit(path.join(dir, entry.name), segments);
      } else if (entry.isFile()) {
        if (!wanted(segments)) continue;
        out.push(segments);
      }
    }
  };
  visit(root, []);
  return { files: out, skipped };
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = fs.realpathSync(path.resolve(args.source));
  const out = path.resolve(args.out);

  if (!fs.statSync(source).isDirectory()) usage('--source is not a directory');
  if (insideOrEqual(repoRoot, out) || insideOrEqual(out, repoRoot)) {
    usage('--out must be outside this repository: the pack holds proprietary game data');
  }
  if (insideOrEqual(source, out) || insideOrEqual(out, source)) usage('--out and --source must not contain each other');

  const rootNames = new Map(fs.readdirSync(source).map((n) => [lower(n), n]));
  if (!rootNames.has('thotd.exe')) usage('THOTD.EXE not found at the top of --source: pass the folder that contains it');

  // The output must be new, empty, or an existing pack of ours; never a random directory.
  if (fs.existsSync(out)) {
    const existing = fs.readdirSync(out);
    if (existing.length > 0 && !existing.includes('manifest.json')) {
      usage('--out exists, is not empty and is not a previous pack (no manifest.json)');
    }
  }

  const { files: found, skipped } = walk(source);
  for (const s of skipped) console.warn(`skipped: ${s}`);
  if (found.length > MAX_FILES) usage(`too many files (${found.length} > ${MAX_FILES})`);

  const bad = found.filter((segs) => !segs.every((s) => SEGMENT.test(s) && !s.endsWith('.') && !s.endsWith(' ')));
  if (bad.length > 0) {
    usage(`file names outside the allowed character set:\n  ${bad.map((b) => b.join('/')).join('\n  ')}`);
  }
  const lowered = new Set();
  for (const segs of found) {
    const key = lower(segs.join('/'));
    if (lowered.has(key)) usage(`duplicate path differing only by case: ${segs.join('/')}`);
    lowered.add(key);
  }
  for (const r of REQUIRED) if (!lowered.has(lower(r))) usage(`required file missing: ${r}`);

  found.sort((a, b) => a.join('/').localeCompare(b.join('/'), 'en'));
  const filesDir = path.join(out, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const entries = [];
  let total = 0;
  for (const segs of found) {
    const rel = segs.join('/');
    const from = path.join(source, ...segs);
    const stat = fs.statSync(from);
    if (stat.size > MAX_FILE_BYTES) usage(`file too large: ${rel}`);
    total += stat.size;
    if (total > MAX_TOTAL_BYTES) usage('total size exceeds the pack limit');

    const sha256 = await hashFile(from);
    const to = path.join(filesDir, ...segs);
    if (!insideOrEqual(filesDir, to)) usage(`refusing path outside the pack: ${rel}`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // Copy next to the target and rename, so a crash never leaves a truncated listed file.
    const tmp = `${to}.part`;
    fs.copyFileSync(from, tmp);
    if (fs.statSync(tmp).size !== stat.size) throw new Error(`copy of ${rel} is the wrong size`);
    fs.renameSync(tmp, to);
    entries.push({ path: rel, size: stat.size, sha256 });
  }

  const version = createHash('sha256')
    .update(entries.map((e) => `${e.path}\0${e.size}\0${e.sha256}\n`).join(''))
    .digest('hex')
    .slice(0, 32);
  const manifest = { schema: 1, game: 'hod1', version, totalBytes: total, files: entries };
  const manifestTmp = path.join(out, 'manifest.json.tmp');
  fs.writeFileSync(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.renameSync(manifestTmp, path.join(out, 'manifest.json'));

  console.log(`pack ready: ${entries.length} files, ${total} bytes, version ${version}`);
  console.log(`serve with: HOD1_GAME_PACK_DIR=<pack dir>`);
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exit(1);
});
