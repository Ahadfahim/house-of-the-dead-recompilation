import type { DiscordCredentials } from './config';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class AdmissionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AdmissionError';
    this.status = status;
    this.code = code;
  }
}

export interface DiscordUser {
  id: string;
  name: string;
  avatar: string | null;
}

const REQUEST_TIMEOUT_MS = 8000;
const SNOWFLAKE = /^\d{5,25}$/;
/**
 * Discord instance IDs are opaque strings; accept a conservative alphabet only.
 * Dot-only IDs (`.`, `..`) are refused: URL normalisation would rewrite them into a different path.
 */
export const INSTANCE_ID_PATTERN = /^(?!\.+$)[A-Za-z0-9._:-]{1,128}$/;

/** A newly cached instance is not re-fetched just because one more user is missing from it. */
const INSTANCE_REFRESH_FLOOR_MS = 1000;

/**
 * Brief cache of activity-instance participant lists, so a burst of admissions for one
 * instance (a whole party joining or reconnecting) costs one bot-token call instead of
 * one per user. Only validated lookups are stored. Entries are short-lived: a user who left
 * the instance may still be admitted until the entry expires, and a user missing from a
 * cached list is looked up again once the entry is older than a second.
 */
export class InstanceLookupCache {
  private readonly entries = new Map<string, { users: ReadonlySet<string>; fetchedAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 1000,
  ) {}

  get(instanceId: string, now: number): { users: ReadonlySet<string>; ageMs: number } | null {
    const entry = this.entries.get(instanceId);
    if (entry === undefined) return null;
    const ageMs = now - entry.fetchedAt;
    if (ageMs < 0 || ageMs >= this.ttlMs) {
      this.entries.delete(instanceId);
      return null;
    }
    return { users: entry.users, ageMs };
  }

  set(instanceId: string, users: Iterable<string>, now: number): void {
    if (this.ttlMs <= 0) return;
    this.entries.delete(instanceId);
    if (this.entries.size >= this.maxEntries) {
      for (const [key, entry] of this.entries) {
        if (now - entry.fetchedAt >= this.ttlMs) this.entries.delete(key);
      }
      // Still full: evict the oldest insertion.
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next();
        if (oldest.done !== true) this.entries.delete(oldest.value);
      }
    }
    this.entries.set(instanceId, { users: new Set(users), fetchedAt: now });
  }
}

export interface InstanceLookup {
  cache: InstanceLookupCache;
  now: number;
}

async function discordFetch(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new AdmissionError(502, 'discord_unreachable', 'Could not reach Discord');
  }
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Exchange a one-time OAuth code for an access token. Only this server holds the client secret. */
export async function exchangeCode(
  fetchImpl: FetchLike,
  apiBase: string,
  creds: DiscordCredentials,
  code: string,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    grant_type: 'authorization_code',
    code,
  });
  const response = await discordFetch(fetchImpl, `${apiBase}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  const json = await readJson(response);
  if (!response.ok) {
    // 400/401 from Discord means the code or the client credentials are wrong; do not echo details.
    throw new AdmissionError(response.status >= 500 ? 502 : 401, 'code_exchange_failed', 'OAuth code exchange failed');
  }
  const token = json?.access_token;
  if (typeof token !== 'string' || token === '') {
    throw new AdmissionError(502, 'code_exchange_failed', 'Discord returned no access token');
  }
  return token;
}

/**
 * GET /oauth2/@me with the user's access token (Discord "Get Current Authorization
 * Information"). Unlike /users/@me it reports which application the token was issued
 * to, so a token minted for another Discord app is refused.
 */
export async function fetchDiscordUser(
  fetchImpl: FetchLike,
  apiBase: string,
  clientId: string,
  accessToken: string,
): Promise<DiscordUser> {
  const response = await discordFetch(fetchImpl, `${apiBase}/oauth2/@me`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (response.status === 401 || response.status === 403) {
    throw new AdmissionError(401, 'invalid_token', 'Discord rejected the access token');
  }
  const body = await readJson(response);
  if (!response.ok) throw new AdmissionError(502, 'discord_error', `Discord returned HTTP ${response.status}`);
  const application = body?.application;
  const applicationId =
    typeof application === 'object' && application !== null ? (application as Record<string, unknown>).id : undefined;
  if (typeof applicationId !== 'string' || applicationId !== clientId) {
    throw new AdmissionError(401, 'wrong_application', 'Access token was not issued to this application');
  }
  const scopes = body?.scopes;
  if (!Array.isArray(scopes) || !scopes.includes('identify')) {
    throw new AdmissionError(401, 'missing_scope', 'Access token lacks the identify scope');
  }
  const json = body?.user;
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new AdmissionError(502, 'discord_error', 'Discord returned no user for the access token');
  }
  const user = json as Record<string, unknown>;
  const id = user.id;
  if (typeof id !== 'string' || !SNOWFLAKE.test(id)) {
    throw new AdmissionError(502, 'discord_error', 'Discord returned an unexpected user object');
  }
  const globalName = typeof user.global_name === 'string' && user.global_name !== '' ? user.global_name : null;
  const username = typeof user.username === 'string' ? user.username : id;
  const avatar = typeof user.avatar === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(user.avatar) ? user.avatar : null;
  return { id, name: globalName ?? username, avatar };
}

/**
 * GET /applications/{app}/activity-instances/{instance} with the bot token.
 * The user must be listed in `users`, and the instance must belong to this application.
 */
export async function assertInstanceMembership(
  fetchImpl: FetchLike,
  apiBase: string,
  creds: DiscordCredentials,
  instanceId: string,
  userId: string,
  lookup?: InstanceLookup,
): Promise<void> {
  if (!INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new AdmissionError(400, 'bad_instance_id', 'Malformed instance ID');
  }
  const cached = lookup?.cache.get(instanceId, lookup.now) ?? null;
  if (cached !== null) {
    if (cached.users.has(userId)) return;
    // Not listed: they may have joined since the lookup, so ask Discord again unless it is very fresh.
    if (cached.ageMs < INSTANCE_REFRESH_FLOOR_MS) {
      throw new AdmissionError(403, 'not_a_participant', 'User is not a participant of this activity instance');
    }
  }
  const url = `${apiBase}/applications/${encodeURIComponent(creds.clientId)}/activity-instances/${encodeURIComponent(instanceId)}`;
  const response = await discordFetch(fetchImpl, url, {
    headers: { Authorization: `Bot ${creds.botToken}`, Accept: 'application/json' },
  });
  if (response.status === 404 || response.status === 400) {
    throw new AdmissionError(403, 'unknown_instance', 'Activity instance not found for this application');
  }
  if (!response.ok) {
    throw new AdmissionError(502, 'discord_error', `Discord returned HTTP ${response.status} for the instance lookup`);
  }
  const json = await readJson(response);
  if (json === null) throw new AdmissionError(502, 'discord_error', 'Discord returned an unexpected instance object');
  // Both fields are documented members of the activity instance object: require them, not just compare if present.
  if (json.application_id !== creds.clientId) {
    throw new AdmissionError(403, 'wrong_application', 'Instance belongs to another application');
  }
  if (json.instance_id !== instanceId) {
    throw new AdmissionError(403, 'wrong_instance', 'Instance ID mismatch');
  }
  const users = json.users;
  if (!Array.isArray(users)) {
    throw new AdmissionError(403, 'not_a_participant', 'User is not a participant of this activity instance');
  }
  const participants = users.filter((u): u is string => typeof u === 'string');
  lookup?.cache.set(instanceId, participants, lookup.now);
  if (!participants.includes(userId)) {
    throw new AdmissionError(403, 'not_a_participant', 'User is not a participant of this activity instance');
  }
}
