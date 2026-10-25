import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BackpressureConfig } from './backpressure';

export interface DiscordCredentials {
  clientId: string;
  clientSecret: string;
  botToken: string;
}

export interface ServerConfig {
  /** INSECURE dev mode: skips every Discord check. Only allowed on a loopback bind address. */
  dev: boolean;
  host: string;
  port: number;
  /** Required unless dev mode is on. */
  discord: DiscordCredentials | null;
  /** Application ID bound into tickets ("dev" when no Discord credentials are configured). */
  appId: string;
  ticketSecret: Buffer;
  /** True when the ticket secret was generated for this process only. */
  ticketSecretEphemeral: boolean;
  ticketTtlMs: number;
  /** Lifetime of a hosted-game-data grant (renewed by the client; separate from the single-use ticket). */
  assetGrantTtlMs: number;
  allowedOrigins: string[];
  staticDir: string | null;
  /** Directory containing staged `berrry/` and `hod1/` runtime bundles (`<repoRoot>/runtime/dist` by default). */
  runtimeDistDir: string | null;
  /**
   * Administrator-generated hosted game pack (see scripts/prepare-game-assets.mjs). Null disables
   * the /api/game-assets routes. Must live outside the source tree; never served as a directory.
   */
  gamePackDir: string | null;
  discordApiBase: string;
  backpressure: BackpressureConfig;
  media: MediaLimits;
  /** Admission requests (/api/token, /api/session) allowed per client IP per minute. */
  admissionRatePerMinute: number;
  /** How long a validated activity-instance participant list is reused, in milliseconds. 0 disables the cache. */
  instanceCacheMs: number;
  maxRooms: number;
  maxRoomMembers: number;
  heartbeatIntervalMs: number;
  helloTimeoutMs: number;
}

export interface MediaLimits {
  /** Largest accepted VideoChunk payload (a keyframe). Must stay well below backpressure.hardLimitBytes. */
  maxVideoChunkBytes: number;
  /** Largest accepted AudioChunk payload. */
  maxAudioChunkBytes: number;
  /** Largest accepted JSON config payload. */
  maxConfigBytes: number;
  /** Sustained media rate accepted from the host connection, bytes per second. */
  hostBytesPerSecond: number;
  /** Burst allowance for host media, bytes. Several maximal video chunks. */
  hostBurstBytes: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const DEFAULT_DISCORD_API = 'https://discord.com/api/v10';

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.replace(/^::ffff:/i, '');
  return a === '::1' || /^127(\.\d{1,3}){3}$/.test(a);
}

function intFrom(value: string | undefined, fallback: number, name: string, min = 0): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`${name} must be an integer >= ${min}`);
  return n;
}

function defaultStaticDir(): string | null {
  // dist/index.js -> ../../client/dist ; src/config.ts -> ../../client/dist
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'client', 'dist');
}

function defaultRuntimeDistDir(): string | null {
  // dist/index.js -> ../../../runtime/dist ; src/config.ts -> ../../../runtime/dist
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..', 'runtime', 'dist');
}

export function loadConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  const dev = env.HOD1_DEV === '1';
  const host = (env.HOST?.trim() || (dev ? '127.0.0.1' : '0.0.0.0'));
  if (dev && !isLoopbackHost(host)) {
    throw new ConfigError(
      `HOD1_DEV=1 is refused: dev mode skips all Discord checks and may only listen on localhost (HOST=${host}).`,
    );
  }

  const clientId = env.DISCORD_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.DISCORD_CLIENT_SECRET?.trim() ?? '';
  const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? '';
  const haveAll = clientId !== '' && clientSecret !== '' && botToken !== '';
  if (dev && (clientId !== '' || clientSecret !== '' || botToken !== '')) {
    throw new ConfigError(
      'HOD1_DEV=1 is refused while Discord credentials are set: dev mode skips every Discord check. Unset HOD1_DEV or the credentials.',
    );
  }
  if (!dev && !haveAll) {
    const missing = [
      clientId === '' ? 'DISCORD_CLIENT_ID' : null,
      clientSecret === '' ? 'DISCORD_CLIENT_SECRET' : null,
      botToken === '' ? 'DISCORD_BOT_TOKEN' : null,
    ].filter(Boolean);
    throw new ConfigError(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const secretText = env.HOD1_TICKET_SECRET?.trim() ?? '';
  if (secretText !== '' && secretText.length < 16) {
    throw new ConfigError('HOD1_TICKET_SECRET must be at least 16 characters');
  }

  const staticEnv = env.HOD1_STATIC_DIR?.trim();
  const runtimeDistEnv = env.HOD1_RUNTIME_DIST?.trim();
  const gamePackEnv = env.HOD1_GAME_PACK_DIR?.trim();
  const dropThreshold = intFrom(env.HOD1_BACKPRESSURE_BYTES, 128 * 1024, 'HOD1_BACKPRESSURE_BYTES', 1024);

  return {
    dev,
    host,
    port: intFrom(env.PORT, 8787, 'PORT'),
    discord: haveAll ? { clientId, clientSecret, botToken } : null,
    appId: haveAll ? clientId : 'dev',
    ticketSecret: secretText !== '' ? Buffer.from(secretText, 'utf8') : randomBytes(32),
    ticketSecretEphemeral: secretText === '',
    ticketTtlMs: intFrom(env.HOD1_TICKET_TTL_SECONDS, 60, 'HOD1_TICKET_TTL_SECONDS', 1) * 1000,
    assetGrantTtlMs: intFrom(env.HOD1_ASSET_GRANT_TTL_SECONDS, 600, 'HOD1_ASSET_GRANT_TTL_SECONDS', 30) * 1000,
    allowedOrigins: (env.HOD1_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    staticDir: staticEnv === undefined || staticEnv === '' ? defaultStaticDir() : staticEnv,
    runtimeDistDir:
      runtimeDistEnv === undefined || runtimeDistEnv === ''
        ? defaultRuntimeDistDir()
        : path.resolve(runtimeDistEnv),
    gamePackDir: gamePackEnv === undefined || gamePackEnv === '' ? null : path.resolve(gamePackEnv),
    discordApiBase: DEFAULT_DISCORD_API,
    backpressure: {
      dropThresholdBytes: dropThreshold,
      audioDropThresholdBytes: dropThreshold * 2,
      hardLimitBytes: dropThreshold * 32,
      keyframeRetryMs: 1000,
    },
    media: {
      // A relayed keyframe may start when the buffer is at most hardLimit/2, so cap each chunk at hardLimit/4.
      maxVideoChunkBytes: Math.min(1024 * 1024, Math.floor((dropThreshold * 32) / 4)),
      maxAudioChunkBytes: 64 * 1024,
      maxConfigBytes: 16 * 1024,
      hostBytesPerSecond: intFrom(env.HOD1_HOST_MEDIA_BYTES_PER_SECOND, 2 * 1024 * 1024, 'HOD1_HOST_MEDIA_BYTES_PER_SECOND', 1024),
      hostBurstBytes: 4 * 1024 * 1024,
    },
    admissionRatePerMinute: intFrom(env.HOD1_ADMISSION_RATE_PER_MINUTE, 30, 'HOD1_ADMISSION_RATE_PER_MINUTE', 1),
    instanceCacheMs: intFrom(env.HOD1_INSTANCE_CACHE_MS, 5000, 'HOD1_INSTANCE_CACHE_MS', 0),
    maxRooms: intFrom(env.HOD1_MAX_ROOMS, 200, 'HOD1_MAX_ROOMS', 1),
    maxRoomMembers: intFrom(env.HOD1_MAX_ROOM_MEMBERS, 50, 'HOD1_MAX_ROOM_MEMBERS', 1),
    heartbeatIntervalMs: 15_000,
    helloTimeoutMs: 10_000,
  };
}
