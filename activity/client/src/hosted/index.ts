import type { AssetManifest } from '@hod1/shared';
import { createAuthorizedFetch, type AssetGrantRequest } from './auth';
import { createBrowserCache, type AssetCache } from './cache';
import { downloadGameAssets, type DownloadProgress, type DownloadResult } from './download';
import { HostedAssetsError } from './errors';
import { DEFAULT_ASSETS_BASE_URL, fetchManifest, type FetchFn } from './manifest';
import { createHostedSource } from './source';
import type { RuntimeSource } from '../runtime/types';

export { CacheStorageAssetCache, MemoryAssetCache, createBrowserCache, type AssetCache } from './cache';
export { AssetGrantError, createAuthorizedFetch, type AssetGrant, type AssetGrantRequest } from './auth';
export { downloadGameAssets, sha256Hex, type DownloadProgress, type DownloadResult } from './download';
export { HostedAssetsError, type HostedAssetsErrorCode } from './errors';
export { DEFAULT_ASSETS_BASE_URL, assetUrl, fetchManifest } from './manifest';
export { HOSTED_ROOT_NAME, createHostedSource } from './source';

export interface HostedLoaderOptions {
  baseUrl?: string;
  fetchImpl?: FetchFn;
  /** Pass null to disable caching; omitted means the browser's Cache Storage when usable. */
  cache?: AssetCache | null;
  /**
   * Source of the short-lived game-data grant. Present when the server requires one (inside
   * Discord); every manifest and file request then carries it in an Authorization header.
   */
  assetGrant?: AssetGrantRequest;
  /** Injectable clock for grant renewal (tests). */
  now?: () => number;
}

export interface HostedLoadResult {
  source: RuntimeSource;
  manifest: AssetManifest;
  stats: Pick<DownloadResult, 'downloadedBytes' | 'cachedBytes' | 'cacheStored' | 'cacheEvicted' | 'cacheNote'>;
}

/**
 * Obtains the game folder from the room server's hosted assets and hands it to the runtime as an
 * ordinary RuntimeSource. Only the elected host calls load(); guests never download game data.
 */
export class HostedGameLoader {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchFn;
  private readonly cache: AssetCache | null;
  private manifest: AssetManifest | null = null;

  constructor(options: HostedLoaderOptions = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_ASSETS_BASE_URL;
    const base: FetchFn = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.fetchImpl = createAuthorizedFetch(options.assetGrant, base, options.now !== undefined ? { now: options.now } : {});
    this.cache = options.cache === undefined ? createBrowserCache() : options.cache;
  }

  /** Confirm the server offers game data (a small request; no game files are fetched). */
  async prepare(signal?: AbortSignal): Promise<AssetManifest> {
    this.manifest = await fetchManifest(this.baseUrl, this.fetchImpl, signal);
    return this.manifest;
  }

  /** Download (or restore from cache) and verify every file. Re-reads the manifest once if the pack changed meanwhile. */
  async load(onProgress?: (progress: DownloadProgress) => void, signal?: AbortSignal): Promise<HostedLoadResult> {
    for (let round = 0; ; round++) {
      const manifest = this.manifest ?? (await this.prepare(signal));
      try {
        const result = await downloadGameAssets({
          manifest,
          baseUrl: this.baseUrl,
          fetchImpl: this.fetchImpl,
          cache: this.cache,
          ...(onProgress !== undefined ? { onProgress } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        const { files, ...stats } = result;
        return { source: createHostedSource(files), manifest, stats };
      } catch (error) {
        if (round === 0 && error instanceof HostedAssetsError && error.code === 'stale-version') {
          this.manifest = null; // the administrator re-prepared the pack: take the new manifest
          continue;
        }
        throw error;
      }
    }
  }
}
