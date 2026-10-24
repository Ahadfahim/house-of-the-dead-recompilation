import type { RuntimeSource } from './types.js';

/** SHA-256 of the two files the runtime is proven against (docs/RUNTIME.md). */
export const REQUIRED_FILES: ReadonlyArray<{ name: string; sha256: string }> = Object.freeze([
  { name: 'THOTD.EXE', sha256: '63b57767005e37a21c6955c0f8d58798daff899c28f3b113e9898e36849f42ed' },
  { name: 'GAMEBIOS.DLL', sha256: '08660cae4bddf37e4b3cc98a9c131c941675430f5447b8149471e7df22d913ac' },
]);

export const MAIN_EXE = 'THOTD.EXE';

/** One game file, with its path relative to the folder that holds THOTD.EXE ('/' separated). */
export interface GameFile {
  path: string;
  file: File;
}

export type Hod1LoadErrorCode = 'no-files' | 'missing-file' | 'hash-mismatch' | 'unsupported-source';

export class Hod1LoadError extends Error {
  readonly code: Hod1LoadErrorCode;
  readonly details: string[];
  constructor(code: Hod1LoadErrorCode, message: string, details: string[] = []) {
    super(message);
    this.name = 'Hod1LoadError';
    this.code = code;
    this.details = details;
  }
}

interface Candidate {
  /** Path segments relative to the picked folder (or its parent, for a FileList). */
  segments: string[];
  file: File | null;
  handle: FileSystemFileHandle | null;
}

const lower = (s: string): string => s.toLowerCase();

/** Directories that are not the game: the DxWnd compatibility wrapper the collection ships beside it. */
const SKIP_DIRS = new Set(['dxwnd']);
/** Host clutter, never game data. */
const SKIP_NAMES = new Set(['thumbs.db', 'desktop.ini']);

function skipped(segments: string[]): boolean {
  const name = lower(segments[segments.length - 1] ?? '');
  if (!name || name.startsWith('.') || SKIP_NAMES.has(name)) return true;
  return segments.slice(0, -1).some((dir) => SKIP_DIRS.has(lower(dir)));
}

async function walkDirectory(dir: FileSystemDirectoryHandle, prefix: string[], out: Candidate[]): Promise<void> {
  // DxWnd/ is never read at all: its 200+ files are a Windows wrapper, not the game.
  for await (const [name, entry] of dir.entries()) {
    const segments = [...prefix, name];
    if (entry.kind === 'directory') {
      if (SKIP_DIRS.has(lower(name))) continue;
      await walkDirectory(entry as FileSystemDirectoryHandle, segments, out);
    } else {
      out.push({ segments, file: null, handle: entry as FileSystemFileHandle });
    }
  }
}

function isFileList(source: RuntimeSource): source is FileList {
  return typeof FileList !== 'undefined' && source instanceof FileList
    || (typeof (source as FileList).length === 'number' && typeof (source as FileList).item === 'function');
}

function isDirectoryHandle(source: RuntimeSource): source is FileSystemDirectoryHandle {
  const s = source as FileSystemDirectoryHandle;
  return s && s.kind === 'directory' && typeof s.entries === 'function';
}

/**
 * Enumerate the user's HOD1 folder and keep only what the game reads.
 *
 * The folder may be the game folder itself or any folder above it: the game root is the
 * directory of the shallowest THOTD.EXE. Under it, DxWnd/ and every other .EXE (the setup
 * and config tools) are dropped; everything else (data, palettes, DLLs, Music/) is kept.
 * Nothing is read here except directory listings.
 */
export async function collectGameFiles(source: RuntimeSource): Promise<GameFile[]> {
  const candidates: Candidate[] = [];
  if (isFileList(source)) {
    for (let i = 0; i < source.length; i++) {
      const file = source.item(i);
      if (!file) continue;
      const rel = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
      candidates.push({ segments: rel.split('/').filter(Boolean), file, handle: null });
    }
  } else if (isDirectoryHandle(source)) {
    await walkDirectory(source, [], candidates);
  } else {
    throw new Hod1LoadError('unsupported-source', 'Select the game folder with a folder picker (directory handle or webkitdirectory FileList).');
  }
  if (!candidates.length) throw new Hod1LoadError('no-files', 'The selected folder is empty.');

  const exes = candidates
    .filter((c) => lower(c.segments[c.segments.length - 1] ?? '') === lower(MAIN_EXE) && !skipped(c.segments))
    .sort((a, b) => a.segments.length - b.segments.length);
  const main = exes[0];
  if (!main) {
    throw new Hod1LoadError('missing-file', `${MAIN_EXE} was not found in the selected folder. Select the folder that contains it.`, [MAIN_EXE]);
  }
  const root = main.segments.slice(0, -1).map(lower);

  const files: GameFile[] = [];
  for (const c of candidates) {
    if (c.segments.length <= root.length) continue;
    if (!root.every((seg, i) => lower(c.segments[i] ?? '') === seg)) continue;
    const rel = c.segments.slice(root.length);
    if (skipped(rel)) continue;
    const name = lower(rel[rel.length - 1] ?? '');
    if (name.endsWith('.exe') && !(rel.length === 1 && name === lower(MAIN_EXE))) continue;
    const file = c.file ?? (c.handle ? await c.handle.getFile() : null);
    if (file) files.push({ path: rel.join('/'), file });
  }
  return files;
}

async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Check THOTD.EXE and GAMEBIOS.DLL at the game root against the proven SHA-256 values. */
export async function verifyRequiredFiles(files: GameFile[]): Promise<Record<string, string>> {
  const byName = new Map(files.filter((f) => !f.path.includes('/')).map((f) => [lower(f.path), f]));
  const missing = REQUIRED_FILES.filter((r) => !byName.has(lower(r.name))).map((r) => r.name);
  if (missing.length) {
    throw new Hod1LoadError('missing-file', `Required game file(s) missing: ${missing.join(', ')}.`, missing);
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Hod1LoadError('unsupported-source', 'File verification needs a secure context (https or localhost).');
  }
  const found: Record<string, string> = {};
  const bad: string[] = [];
  for (const req of REQUIRED_FILES) {
    const entry = byName.get(lower(req.name));
    if (!entry) continue;
    const hex = await sha256Hex(entry.file);
    found[req.name] = hex;
    if (hex !== req.sha256) bad.push(`${req.name}: sha256 ${hex}, expected ${req.sha256}`);
  }
  if (bad.length) {
    throw new Hod1LoadError('hash-mismatch', 'This is not the supported 1998 PC release of The House of the Dead (file hashes differ).', bad);
  }
  return found;
}
