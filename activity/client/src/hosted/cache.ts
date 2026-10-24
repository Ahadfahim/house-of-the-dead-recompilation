import type { AssetManifestFile } from '@hod1/shared';

/**
 * Versioned browser cache for verified game files. Entries are only ever written after the size
 * and SHA-256 were checked, and are keyed by manifest version, so a re-prepared pack never mixes
 * with old files. Caching is best effort: any failure (no Cache API, blocked storage, quota)
 * degrades to "download again next time" and never fails the launch.
 */
export interface AssetCache {
  /** A previously stored file, or null (also when the stored copy has the wrong size). */
  get(version: string, file: AssetManifestFile): Promise<Blob | null>;
  /** Store a verified file. Returns false when it was not stored. */
  put(version: string, file: AssetManifestFile, blob: Blob): Promise<boolean>;
  /** Before downloading `bytes` for `version`: drop stale versions, and say whether caching is possible. */
  prepare(version: string, bytes: number): Promise<CacheStatus>;
  /** Why caching is off, once it is. */
  readonly disabledReason: string | null;
}

export interface CacheStatus {
  enabled: boolean;
  reason?: string;
}

export const CACHE_PREFIX = 'hod1-assets-';
const KEY_ORIGIN = 'https://hod1-assets.invalid';

function cacheKey(version: string, path: string): string {
  return `${KEY_ORIGIN}/${version}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

export interface StorageEstimator {
  estimate(): Promise<{ quota?: number; usage?: number }>;
}

/** Cache Storage backed implementation. */
export class CacheStorageAssetCache implements AssetCache {
  private reason: string | null = null;

  constructor(
    private readonly storage: CacheStorage,
    private readonly estimator: StorageEstimator | null = null,
  ) {}

  get disabledReason(): string | null {
    return this.reason;
  }

  private disable(reason: string): void {
    this.reason ??= reason;
  }

  async prepare(version: string, bytes: number): Promise<CacheStatus> {
    try {
      // Only caches this app created (its own prefix), and only other versions than the current one.
      for (const name of await this.storage.keys()) {
        if (name.startsWith(CACHE_PREFIX) && name !== CACHE_PREFIX + version) await this.storage.delete(name);
      }
    } catch (error) {
      this.disable(`browser storage is unavailable (${(error as Error).message})`);
      return { enabled: false, reason: this.reason! };
    }
    if (this.estimator !== null) {
      try {
        const { quota, usage } = await this.estimator.estimate();
        if (typeof quota === 'number' && quota > 0) {
          const alreadyHeld = await this.countBytesHeld(version);
          const free = quota - (usage ?? 0);
          if (free + alreadyHeld < bytes) {
            this.disable(`not enough browser storage to cache the game data (${Math.round(free / 1048576)} MB free)`);
            return { enabled: false, reason: this.reason! };
          }
        }
      } catch {
        // No estimate: try anyway; a failed put switches caching off.
      }
    }
    return { enabled: true };
  }

  /** Rough credit for files already stored for this version. */
  private async countBytesHeld(version: string): Promise<number> {
    try {
      const cache = await this.storage.open(CACHE_PREFIX + version);
      let total = 0;
      for (const request of await cache.keys()) {
        total += Number((await cache.match(request))?.headers.get('Content-Length') ?? 0) || 0;
      }
      return total;
    } catch {
      return 0;
    }
  }

  async get(version: string, file: AssetManifestFile): Promise<Blob | null> {
    if (this.reason !== null) return null;
    try {
      const cache = await this.storage.open(CACHE_PREFIX + version);
      const response = await cache.match(cacheKey(version, file.path));
      if (response === undefined) return null;
      const blob = await response.blob();
      if (blob.size === file.size) return blob;
      await cache.delete(cacheKey(version, file.path));
      return null;
    } catch {
      return null;
    }
  }

  async put(version: string, file: AssetManifestFile, blob: Blob): Promise<boolean> {
    if (this.reason !== null) return false;
    try {
      const cache = await this.storage.open(CACHE_PREFIX + version);
      await cache.put(
        cacheKey(version, file.path),
        new Response(blob, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size) } }),
      );
      return true;
    } catch (error) {
      const name = (error as { name?: string }).name;
      this.disable(
        name === 'QuotaExceededError'
          ? 'browser storage quota exceeded; continuing without caching'
          : `could not write the browser cache (${(error as Error).message})`,
      );
      return false;
    }
  }
}

/** In-memory implementation: tests, and environments without Cache Storage. */
export class MemoryAssetCache implements AssetCache {
  readonly entries = new Map<string, Blob>();
  disabledReason: string | null = null;
  /** Test hook: refuse writes after this many bytes, like a browser quota. */
  quotaBytes = Number.POSITIVE_INFINITY;
  private held = 0;

  async prepare(version: string): Promise<CacheStatus> {
    for (const key of [...this.entries.keys()]) {
      if (!key.startsWith(`${version}/`)) {
        this.held -= this.entries.get(key)!.size;
        this.entries.delete(key);
      }
    }
    return { enabled: true };
  }

  async get(version: string, file: AssetManifestFile): Promise<Blob | null> {
    const blob = this.entries.get(`${version}/${file.path}`);
    return blob !== undefined && blob.size === file.size ? blob : null;
  }

  async put(version: string, file: AssetManifestFile, blob: Blob): Promise<boolean> {
    if (this.disabledReason !== null) return false;
    if (this.held + blob.size > this.quotaBytes) {
      this.disabledReason = 'browser storage quota exceeded; continuing without caching';
      return false;
    }
    this.held += blob.size;
    this.entries.set(`${version}/${file.path}`, blob);
    return true;
  }
}

/** The browser's Cache Storage when usable, else null (downloads then simply are not remembered). */
export function createBrowserCache(): AssetCache | null {
  if (typeof caches === 'undefined') return null;
  const estimator =
    typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function'
      ? { estimate: () => navigator.storage.estimate() }
      : null;
  return new CacheStorageAssetCache(caches, estimator);
}
