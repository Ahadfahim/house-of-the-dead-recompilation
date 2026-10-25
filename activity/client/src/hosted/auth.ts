import { HostedAssetsError } from './errors';
import type { FetchFn } from './manifest';

/**
 * Game-data access for the hosted-assets path.
 *
 * The room server only serves /api/game-assets to a holder of a short-lived grant, which the
 * session obtains from /api/assets/grant by presenting the Discord access token it already holds
 * (in memory). The grant is sent in an `Authorization` header and kept in memory only: never in a
 * URL, storage, Cache Storage or a log line.
 */
export interface AssetGrant {
  token: string;
  /** Lifetime as the server defines it. Measured on the local clock from receipt, so clock skew cannot matter. */
  ttlMs: number;
}

/** Asks the session's server for a fresh grant. Rejects with AssetGrantError for a refusal. */
export type AssetGrantRequest = (signal: AbortSignal) => Promise<AssetGrant>;

export class AssetGrantError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AssetGrantError';
  }
}

export interface AuthorizedFetchOptions {
  /** Injectable clock (epoch milliseconds) for tests. */
  now?: () => number;
}

/** Renew this long before the grant would expire, so a request never starts with a nearly dead grant. */
function renewLeadMs(ttlMs: number): number {
  return Math.min(30_000, Math.floor(ttlMs / 4));
}

function grantFailure(error: unknown): HostedAssetsError {
  if (error instanceof HostedAssetsError) return error;
  if (error instanceof AssetGrantError) {
    if (error.status === 404 && error.code === 'game_assets_not_configured') return new HostedAssetsError('not-configured', error.message);
    if (error.status === 401 || error.status === 403) {
      return new HostedAssetsError('unauthorized', `Game data access was refused: ${error.message}`);
    }
    return new HostedAssetsError('unavailable', `Could not get access to the game data: ${error.message}`);
  }
  return new HostedAssetsError('network', `Could not reach the game server for game data access (${(error as Error).message}).`);
}

interface Held {
  token: string;
  renewAt: number;
}

interface Refresh {
  promise: Promise<Held>;
  waiters: number;
  controller: AbortController;
  /** Set when the last waiter left: the request is abandoned and its outcome must not be used. */
  canceled: boolean;
}

/**
 * Wrap `base` so every request carries the current grant.
 *
 *  - The grant is fetched lazily before the first request and renewed shortly before it expires.
 *  - Concurrent callers that need a grant share ONE request; that request is cancelled only once
 *    every caller waiting on it has aborted, and a caller's own abort ends only its own wait.
 *  - A 401 means the grant expired or was replaced: the request is retried ONCE with a freshly
 *    obtained grant (also shared). A second 401 is returned as is - there is no retry loop - and
 *    the caller reports it as an authorization failure.
 *  - Without a grant provider (local development) requests pass through untouched.
 */
export function createAuthorizedFetch(
  request: AssetGrantRequest | undefined,
  base: FetchFn,
  options: AuthorizedFetchOptions = {},
): FetchFn {
  if (request === undefined) return base;
  const now = options.now ?? Date.now;
  let held: Held | null = null;
  let refresh: Refresh | null = null;

  const startRefresh = (): Refresh => {
    const controller = new AbortController();
    const entry: Refresh = {
      controller,
      waiters: 0,
      canceled: false,
      promise: request(controller.signal).then(
        (grant) => {
          const next: Held = { token: grant.token, renewAt: now() + grant.ttlMs - renewLeadMs(grant.ttlMs) };
          // A provider may still resolve after its request was cancelled; that late grant must not
          // replace what a newer request has stored.
          if (!entry.canceled) held = next;
          return next;
        },
        (error: unknown) => {
          throw grantFailure(error);
        },
      ),
    };
    const clear = (): void => {
      if (refresh === entry) refresh = null;
    };
    entry.promise.then(clear, clear);
    return entry;
  };

  /** Abandon a refresh nobody waits for. It is detached at once, so the next caller starts a new request instead of joining the dying one. */
  const cancelRefresh = (entry: Refresh): void => {
    entry.canceled = true;
    if (refresh === entry) refresh = null;
    entry.controller.abort();
  };

  const awaitRefresh = (signal: AbortSignal | undefined): Promise<Held> => {
    const entry = (refresh ??= startRefresh());
    entry.waiters++;
    return new Promise<Held>((resolve, reject) => {
      let settled = false;
      const leave = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        leave();
        // The last caller to walk away cancels the shared request; the others keep waiting.
        if (--entry.waiters === 0) cancelRefresh(entry);
        reject(new HostedAssetsError('aborted', 'Game data download was cancelled.'));
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          leave();
          entry.waiters--;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          leave();
          entry.waiters--;
          reject(error);
        },
      );
    });
  };

  /** A usable grant, other than `rejected` (the token the server just refused), renewing if needed. */
  const obtain = async (signal: AbortSignal | undefined, rejected?: string): Promise<Held> => {
    const current = held;
    if (current !== null && current.token !== rejected && now() < current.renewAt) return current;
    return awaitRefresh(signal);
  };

  const send = (input: string, init: RequestInit | undefined, token: string): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return base(input, { ...init, headers });
  };

  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    const used = await obtain(signal);
    const first = await send(input, init, used.token);
    if (first.status !== 401) return first;
    await first.body?.cancel().catch(() => undefined);
    // Another request may already have replaced the refused grant; `obtain` then reuses theirs.
    const renewed = await obtain(signal, used.token);
    return send(input, init, renewed.token);
  };
}
