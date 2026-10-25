import { DiscordSDK, Events } from '@discord/embedded-app-sdk';
import type { AssetGrant } from '../hosted/auth';
import { AssetGrantError } from '../hosted/auth';
import { FatalConnectionError } from './connection';

export interface Identity {
  userId: string;
  name: string;
  instanceId: string;
  mode: 'discord' | 'dev';
}

export interface DiscordParticipant {
  id: string;
  name: string;
}

export interface SessionProvider {
  identity: Identity;
  /** Fresh WebSocket URL; in Discord this revalidates admission and mints a new single-use ticket. */
  getWsUrl(): Promise<string>;
  /**
   * Short-lived grant for the server's hosted game data, obtained by re-presenting this session's
   * (memory-only) Discord access token. Absent in dev mode, where the local server needs none.
   * The grant is a separate credential from the WebSocket ticket and never goes in a URL.
   */
  requestAssetGrant?(signal: AbortSignal): Promise<AssetGrant>;
  /** Discord's own view of who is in the Activity (not the game server's roster). */
  onParticipants(listener: (participants: DiscordParticipant[]) => void): void;
  dispose(): void;
}

export class NotInDiscordError extends Error {
  constructor() {
    super('This Activity must be opened inside Discord.');
    this.name = 'NotInDiscordError';
  }
}

function wsUrl(path: string): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${path}`;
}

async function requestJson<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal !== undefined ? { signal } : {}),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof json.message === 'string' ? json.message : `HTTP ${response.status}`;
    // 4xx means the server refused us: retrying will not help.
    throw response.status >= 400 && response.status < 500
      ? new FatalConnectionError(message)
      : new Error(message);
  }
  return json as T;
}

/**
 * Establish identity.
 *  - Inside Discord (the iframe URL carries frame_id): SDK handshake: ready, authorize with the
 *    minimal `identify` scope, POST the one-time code to /api/token, authenticate, then every
 *    connect asks /api/session for a ticket (server verifies the user and the instance).
 *  - Outside Discord, only in a dev build: an INSECURE mock identity from the query string.
 */
export async function createSession(): Promise<SessionProvider> {
  const params = new URLSearchParams(location.search);
  if (params.has('frame_id')) return discordSession();
  if (__HOD1_DEV__) return devSession(params);
  throw new NotInDiscordError();
}

async function discordSession(): Promise<SessionProvider> {
  let clientId = import.meta.env.VITE_DISCORD_CLIENT_ID ?? '';
  if (clientId === '') {
    const config = await requestJson<{ clientId: string | null }>('/api/config');
    if (config.clientId === null) throw new Error('The server has no Discord client ID configured.');
    clientId = config.clientId;
  }
  const sdk = new DiscordSDK(clientId);
  await sdk.ready();
  const { code } = await sdk.commands.authorize({
    client_id: clientId,
    response_type: 'code',
    state: '',
    prompt: 'none',
    scope: ['identify'],
  });
  const token = await requestJson<{ access_token: string }>('/api/token', { code });
  // Kept in memory only; never logged or persisted.
  const accessToken = token.access_token;
  const auth = await sdk.commands.authenticate({ access_token: accessToken });
  const identity: Identity = {
    userId: auth.user.id,
    name: auth.user.global_name ?? auth.user.username,
    instanceId: sdk.instanceId,
    mode: 'discord',
  };

  let participantListener: ((p: DiscordParticipant[]) => void) | null = null;
  const toList = (
    list: { id: string; username: string; global_name?: string | null | undefined; nickname?: string | undefined }[],
  ): DiscordParticipant[] =>
    list.map((p) => ({ id: p.id, name: p.nickname ?? p.global_name ?? p.username }));
  const onUpdate = (event: { participants: Parameters<typeof toList>[0] }): void => {
    participantListener?.(toList(event.participants));
  };
  void sdk.subscribe(Events.ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE, onUpdate).catch(() => undefined);

  return {
    identity,
    async getWsUrl() {
      const session = await requestJson<{ ticket: string }>('/api/session', {
        access_token: accessToken,
        instance_id: sdk.instanceId,
      });
      return wsUrl(`/ws?ticket=${encodeURIComponent(session.ticket)}`);
    },
    async requestAssetGrant(signal) {
      const response = await fetch('/api/assets/grant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_token: accessToken, instance_id: sdk.instanceId }),
        cache: 'no-store',
        signal,
      });
      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        const message = typeof json.message === 'string' ? json.message : `HTTP ${response.status}`;
        throw new AssetGrantError(response.status, typeof json.error === 'string' ? json.error : 'error', message);
      }
      if (typeof json.grant !== 'string' || typeof json.ttl_ms !== 'number' || !(json.ttl_ms > 0)) {
        throw new AssetGrantError(502, 'bad_response', 'The server sent an unusable game data grant.');
      }
      return { token: json.grant, ttlMs: json.ttl_ms };
    },
    onParticipants(listener) {
      participantListener = listener;
      void sdk.commands.getActivityInstanceConnectedParticipants().then(
        (r) => listener(toList(r.participants)),
        () => undefined,
      );
    },
    dispose() {
      participantListener = null;
      void sdk.unsubscribe(Events.ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE, onUpdate).catch(() => undefined);
    },
  };
}

function devSession(params: URLSearchParams): SessionProvider {
  const clean = (v: string): string => v.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  let userId = clean(params.get('user') ?? '');
  if (userId === '') {
    try {
      userId = sessionStorage.getItem('hod1-dev-user') ?? '';
    } catch {
      userId = '';
    }
  }
  if (userId === '') {
    userId = `dev-${Math.random().toString(36).slice(2, 6)}`;
    try {
      sessionStorage.setItem('hod1-dev-user', userId);
    } catch {
      // sessionStorage can be unavailable; the identity is then per page load.
    }
  }
  const name = (params.get('name') ?? userId).slice(0, 64);
  const instanceId = clean(params.get('instance') ?? '') || 'dev-instance';
  return {
    identity: { userId, name, instanceId, mode: 'dev' },
    getWsUrl: () =>
      Promise.resolve(
        wsUrl(
          `/ws?devUser=${encodeURIComponent(userId)}&devName=${encodeURIComponent(name)}&instanceId=${encodeURIComponent(instanceId)}`,
        ),
      ),
    onParticipants: () => undefined,
    dispose: () => undefined,
  };
}
