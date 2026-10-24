/**
 * Hosted game-asset manifest: the explicit list of files a browser host may download.
 *
 * The server generates it (scripts/prepare-game-assets.mjs), serves it, and validates it on
 * load; the client validates it again because it is untrusted input there. Paths are always
 * relative to the folder that holds THOTD.EXE and never carry host-side directories.
 */

export const ASSET_MANIFEST_SCHEMA = 1;
export const ASSET_GAME_ID = 'hod1';

export const MAX_ASSET_FILES = 2000;
export const MAX_ASSET_FILE_BYTES = 1024 * 1024 * 1024;
export const MAX_ASSET_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PATH_LENGTH = 240;
const MAX_PATH_DEPTH = 8;

export interface AssetManifestFile {
  /** Relative path, "/" separated, case preserved. */
  path: string;
  size: number;
  /** Lowercase hex SHA-256 of the file content. */
  sha256: string;
}

export interface AssetManifest {
  schema: typeof ASSET_MANIFEST_SCHEMA;
  game: typeof ASSET_GAME_ID;
  /** Content-derived version id (lowercase hex). Used in URLs and as the browser cache key. */
  version: string;
  totalBytes: number;
  files: AssetManifestFile[];
}

export class AssetManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetManifestError';
  }
}

/** Files every hosted pack must provide at its root. */
export const REQUIRED_ASSET_FILES: readonly string[] = ['THOTD.EXE', 'GAMEBIOS.DLL'];

const SEGMENT = /^[A-Za-z0-9_()+\- ][A-Za-z0-9_.()+\- ]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^[0-9a-f]{16,64}$/;

/** Directories that are not game data (the DxWnd compatibility wrapper the collection ships). */
const EXCLUDED_DIRS = new Set(['dxwnd']);

/**
 * True for a safe relative asset path: plain segments from a conservative character set, no
 * dot segments, no separators other than "/", and never a DxWnd path or a stray executable
 * (only the root THOTD.EXE may be an .exe).
 */
export function isSafeAssetPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) return false;
  const segments = path.split('/');
  if (segments.length > MAX_PATH_DEPTH) return false;
  for (const [i, segment] of segments.entries()) {
    if (!SEGMENT.test(segment)) return false;
    if (segment.endsWith('.') || segment.endsWith(' ')) return false;
    if (i < segments.length - 1 && EXCLUDED_DIRS.has(segment.toLowerCase())) return false;
  }
  const last = segments[segments.length - 1]!.toLowerCase();
  if (last === 'thumbs.db' || last === 'desktop.ini') return false;
  if (last.endsWith('.exe') && !(segments.length === 1 && last === 'thotd.exe')) return false;
  return true;
}

function fail(message: string): never {
  throw new AssetManifestError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate untrusted JSON as a manifest. Throws AssetManifestError describing the first problem. */
export function parseAssetManifest(value: unknown): AssetManifest {
  if (!isRecord(value)) fail('manifest is not an object');
  if (value.schema !== ASSET_MANIFEST_SCHEMA) fail(`unsupported manifest schema ${String(value.schema)}`);
  if (value.game !== ASSET_GAME_ID) fail('manifest is for a different game');
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) fail('manifest version is malformed');
  if (!Array.isArray(value.files) || value.files.length === 0) fail('manifest lists no files');
  if (value.files.length > MAX_ASSET_FILES) fail('manifest lists too many files');

  const seen = new Set<string>();
  const files: AssetManifestFile[] = [];
  let total = 0;
  for (const entry of value.files as unknown[]) {
    if (!isRecord(entry)) fail('manifest file entry is not an object');
    const { path, size, sha256 } = entry;
    if (!isSafeAssetPath(path)) fail(`manifest contains an unsafe path: ${JSON.stringify(path)}`);
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > MAX_ASSET_FILE_BYTES) {
      fail(`manifest size is invalid for ${path}`);
    }
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) fail(`manifest hash is invalid for ${path}`);
    const key = path.toLowerCase();
    if (seen.has(key)) fail(`manifest lists ${path} twice (case-insensitive)`);
    seen.add(key);
    total += size;
    if (total > MAX_ASSET_TOTAL_BYTES) fail('manifest total size is too large');
    files.push({ path, size, sha256 });
  }
  if (value.totalBytes !== total) fail('manifest totalBytes does not match the file sizes');
  for (const required of REQUIRED_ASSET_FILES) {
    if (!seen.has(required.toLowerCase())) fail(`manifest lacks required file ${required}`);
  }
  return { schema: ASSET_MANIFEST_SCHEMA, game: ASSET_GAME_ID, version: value.version, totalBytes: total, files };
}
