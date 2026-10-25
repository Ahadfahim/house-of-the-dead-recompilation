import type { AssetManifest, AssetManifestFile } from '@hod1/shared';
import type { AssetCache } from './cache';
import { HostedAssetsError } from './errors';
import { assetUrl, unauthorizedFailure, type FetchFn } from './manifest';

export interface DownloadProgress {
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** Bytes that came from the browser cache rather than the network. */
  cachedBytes: number;
  /** A file currently in flight. */
  currentFile?: string;
}

export interface DownloadedFile {
  path: string;
  blob: Blob;
}

export interface DownloadResult {
  files: DownloadedFile[];
  downloadedBytes: number;
  cachedBytes: number;
  /** Files stored in the browser cache by this run. */
  cacheStored: number;
  /** Cached copies that failed their SHA-256 check, were evicted and downloaded again. */
  cacheEvicted: number;
  /** Why the cache could not be used (quota, blocked storage), if it could not. */
  cacheNote: string | null;
}

export interface DownloadOptions {
  manifest: AssetManifest;
  baseUrl: string;
  fetchImpl: FetchFn;
  /** Best-effort cache; null disables caching. */
  cache?: AssetCache | null;
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  /** Parallel file transfers. */
  concurrency?: number;
  /** Attempts per file for transient failures. */
  attempts?: number;
  retryDelayMs?: number;
  /** Replaceable for tests. */
  sha256?: (data: ArrayBuffer) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  if (typeof crypto === 'undefined' || crypto.subtle === undefined) {
    throw new HostedAssetsError('unsupported', 'Verifying game data needs a secure context (https or localhost).');
  }
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Obtain every manifest file: from the versioned cache when present, otherwise from the server.
 * Each network download is checked for size and SHA-256 before it is returned or cached.
 */
export async function downloadGameAssets(options: DownloadOptions): Promise<DownloadResult> {
  const { manifest, baseUrl, fetchImpl, signal } = options;
  const cache = options.cache ?? null;
  const hash = options.sha256 ?? sha256Hex;
  const sleep = options.sleep ?? defaultSleep;
  const attempts = Math.max(1, options.attempts ?? 3);
  const retryDelayMs = options.retryDelayMs ?? 500;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));

  const progress: DownloadProgress = {
    filesDone: 0,
    filesTotal: manifest.files.length,
    bytesDone: 0,
    bytesTotal: manifest.totalBytes,
    cachedBytes: 0,
  };
  const emit = (current?: string): void => {
    const snapshot = { ...progress };
    if (current !== undefined) snapshot.currentFile = current;
    options.onProgress?.(snapshot);
  };
  const throwIfAborted = (): void => {
    if (signal?.aborted === true) throw new HostedAssetsError('aborted', 'Game data download was cancelled.');
  };

  let cacheNote: string | null = null;
  if (cache !== null) {
    const status = await cache.prepare(manifest.version, manifest.totalBytes);
    if (!status.enabled) cacheNote = status.reason ?? 'caching is unavailable';
  }

  const result = new Map<string, Blob>();
  let downloadedBytes = 0;
  let cacheStored = 0;
  let cacheEvicted = 0;

  const fetchOnce = async (file: AssetManifestFile): Promise<Blob> => {
    let counted = 0;
    const undo = (): void => {
      progress.bytesDone -= counted;
      counted = 0;
    };
    try {
      let response: Response;
      try {
        response = await fetchImpl(assetUrl(baseUrl, manifest.version, file.path), {
          cache: 'no-store',
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (error) {
        if (error instanceof HostedAssetsError) throw error;
        throwIfAborted();
        throw new HostedAssetsError('network', `Network error while downloading ${file.path} (${(error as Error).message}).`, file.path);
      }
      if (response.status === 401) throw await unauthorizedFailure(response, file.path);
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostedAssetsError('stale-version', `${file.path} is not available for this game data version.`, file.path);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostedAssetsError('http', `The server answered HTTP ${response.status} for ${file.path}.`, file.path);
      }

      const chunks: Uint8Array[] = [];
      let received = 0;
      const take = (chunk: Uint8Array): void => {
        received += chunk.length;
        // The manifest size is authoritative: never buffer more than it promises.
        if (received > file.size) {
          throw new HostedAssetsError('size-mismatch', `${file.path} is larger than the manifest says.`, file.path);
        }
        chunks.push(chunk);
        counted += chunk.length;
        progress.bytesDone += chunk.length;
        emit(file.path);
      };
      try {
        if (response.body === null) {
          take(new Uint8Array(await response.arrayBuffer()));
        } else {
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              take(value);
            }
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            throw error;
          }
        }
      } catch (error) {
        if (error instanceof HostedAssetsError) throw error;
        throwIfAborted();
        throw new HostedAssetsError('network', `The download of ${file.path} was interrupted (${(error as Error).message}).`, file.path);
      }
      if (received !== file.size) {
        throw new HostedAssetsError('size-mismatch', `${file.path} is ${received} bytes, expected ${file.size}.`, file.path);
      }
      const blob = new Blob(chunks as BlobPart[], { type: 'application/octet-stream' });
      const actual = await hash(await blob.arrayBuffer());
      if (actual !== file.sha256) {
        throw new HostedAssetsError('integrity', `${file.path} failed its integrity check (SHA-256 mismatch).`, file.path);
      }
      return blob;
    } catch (error) {
      undo();
      throw error;
    }
  };

  const obtain = async (file: AssetManifestFile): Promise<void> => {
    throwIfAborted();
    if (cache !== null && cacheNote === null) {
      const cached = await cache.get(manifest.version, file);
      if (cached !== null) {
        // The cache is not trusted: a stored copy can keep its size and still be corrupt. Hash the
        // very Blob that is handed on, so the verified bytes and the delivered bytes are the same.
        const intact = (await hash(await cached.arrayBuffer())) === file.sha256;
        throwIfAborted();
        if (intact) {
          result.set(file.path, cached);
          progress.bytesDone += file.size;
          progress.cachedBytes += file.size;
          progress.filesDone++;
          emit(file.path);
          return;
        }
        // Evict the bad entry and fall through to a normal verified download (which re-stores it).
        cacheEvicted++;
        await cache.delete(manifest.version, file);
      }
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const blob = await fetchOnce(file);
        result.set(file.path, blob);
        downloadedBytes += file.size;
        progress.filesDone++;
        emit(file.path);
        if (cache !== null && cacheNote === null) {
          if (await cache.put(manifest.version, file, blob)) cacheStored++;
          else cacheNote = cache.disabledReason ?? 'could not write the browser cache';
        }
        return;
      } catch (error) {
        lastError = error;
        if (!(error instanceof HostedAssetsError) || !error.retryable || attempt === attempts) break;
        await sleep(retryDelayMs * attempt);
        throwIfAborted();
      }
    }
    throw lastError;
  };

  emit();
  const queue = [...manifest.files];
  let failure: unknown = null;
  const worker = async (): Promise<void> => {
    while (failure === null) {
      const file = queue.shift();
      if (file === undefined) return;
      try {
        await obtain(file);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  if (failure !== null) throw failure;

  return {
    files: manifest.files.map((f) => ({ path: f.path, blob: result.get(f.path)! })),
    downloadedBytes,
    cachedBytes: progress.cachedBytes,
    cacheStored,
    cacheEvicted,
    cacheNote,
  };
}
