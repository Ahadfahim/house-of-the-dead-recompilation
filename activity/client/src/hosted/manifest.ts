import { AssetManifestError, parseAssetManifest, type AssetManifest } from '@hod1/shared';
import { HostedAssetsError } from './errors';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_ASSETS_BASE_URL = '/api/game-assets';

/** URL of one game file; the version in the path makes it immutable. Segments are encoded individually. */
export function assetUrl(baseUrl: string, version: string, path: string): string {
  return `${baseUrl}/v/${version}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * The failure for a 401 that survived the one automatic grant renewal. The body's error code only
 * picks the wording; nothing from it (and never a token) is trusted beyond that.
 */
export async function unauthorizedFailure(response: Response, path?: string): Promise<HostedAssetsError> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  const what = path === undefined ? 'the game data' : path;
  let reason = "the server did not accept this browser's game data access";
  if (body.error === 'grant_expired') reason = 'the access grant expired and could not be renewed';
  else if (body.error === 'grant_wrong_pack') reason = 'the access grant is for a different game data version';
  else if (body.error === 'grant_wrong_app') reason = 'the access grant is for a different application';
  return new HostedAssetsError('unauthorized', `Not allowed to read ${what}: ${reason}. Reload the activity to try again.`, path);
}

/** Fetch and validate the server's manifest. The manifest is untrusted input. */
export async function fetchManifest(baseUrl: string, fetchImpl: FetchFn, signal?: AbortSignal): Promise<AssetManifest> {
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/manifest`, { cache: 'no-store', ...(signal !== undefined ? { signal } : {}) });
  } catch (error) {
    if (error instanceof HostedAssetsError) throw error;
    if (signal?.aborted === true) throw new HostedAssetsError('aborted', 'Game data download was cancelled.');
    throw new HostedAssetsError('network', `Could not reach the game data server (${(error as Error).message}).`);
  }
  if (response.status === 401) throw await unauthorizedFailure(response);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
    const detail = typeof body.message === 'string' ? body.message : `HTTP ${response.status}`;
    if (response.status === 404 && body.error === 'game_assets_not_configured') {
      throw new HostedAssetsError('not-configured', detail);
    }
    throw new HostedAssetsError('unavailable', `Hosted game data is unavailable: ${detail}`);
  }
  try {
    return parseAssetManifest(await response.json());
  } catch (error) {
    const reason = error instanceof AssetManifestError ? error.message : 'not valid JSON';
    throw new HostedAssetsError('manifest-invalid', `The game data manifest was rejected: ${reason}.`);
  }
}
