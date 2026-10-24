import type { IncomingMessage } from 'node:http';
import { isLoopbackAddress, isLoopbackHost, type ServerConfig } from './config';
import { INSTANCE_ID_PATTERN } from './discord';
import type { ClientIdentity } from './hub';
import type { Logger } from './logger';
import { TicketError, TicketReplayGuard, verifyTicket } from './ticket';

export type UpgradeAuth =
  | { ok: true; identity: ClientIdentity; mode: 'ticket' | 'dev' }
  | { ok: false; status: number; code: string };

const DEV_USER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface AuthContext {
  config: ServerConfig;
  now: () => number;
  replay: TicketReplayGuard;
  logger: Logger;
}

/** Headers a reverse proxy or tunnel (cloudflared, ngrok, Discord proxy) adds to relayed requests. */
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip', 'cf-ray', 'true-client-ip'];

function hostHeaderName(host: string | undefined): string {
  if (host === undefined) return '';
  // "[::1]:8787" -> "::1", "localhost:8787" -> "localhost"
  const bracket = /^\[([^\]]*)\]/.exec(host);
  return bracket !== null ? bracket[1]! : host.replace(/:\d*$/, '');
}

/**
 * Dev identities are only honoured for a direct local connection: loopback peer,
 * no proxy/tunnel headers, loopback Host, and (for browser clients) a loopback
 * Origin. A tunnel to localhost or a hostile web page connecting to localhost
 * must not gain a mock identity.
 */
export function isDirectLocalRequest(req: IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  if (PROXY_HEADERS.some((name) => req.headers[name] !== undefined)) return false;
  if (!isLoopbackHost(hostHeaderName(req.headers.host))) return false;

  const origin = req.headers.origin;
  // Native/CLI clients do not send Origin. Their local-only access remains available.
  if (origin === undefined) return true;
  if (typeof origin !== 'string') return false;

  try {
    const parsed = new URL(origin);
    return (
      parsed.origin === origin &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isLoopbackHost(parsed.hostname)
    );
  } catch {
    // Includes the browser's opaque "null" origin and malformed Origin values.
    return false;
  }
}

function cleanName(value: string | null, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return cleaned === '' ? fallback : cleaned;
}

/**
 * Authorise a WebSocket upgrade before it is accepted.
 *
 *  - Normal mode: `?ticket=` must be a valid, unexpired, unused HMAC ticket
 *    issued by POST /api/session for this application.
 *  - DEV mode (HOD1_DEV=1, direct loopback only; proxied/tunnelled requests are
 *    refused): `?devUser=&devName=&instanceId=` supplies a mock identity and NO
 *    Discord check happens. This is insecure and logged on every use.
 */
export function authenticateUpgrade(req: IncomingMessage, url: URL, ctx: AuthContext): UpgradeAuth {
  const { config, now, replay, logger } = ctx;

  if (config.allowedOrigins.length > 0) {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !config.allowedOrigins.includes(origin)) {
      return { ok: false, status: 403, code: 'bad_origin' };
    }
  }

  const ticket = url.searchParams.get('ticket');
  if (ticket !== null) {
    try {
      const claims = verifyTicket(config.ticketSecret, ticket, now(), config.appId);
      if (!INSTANCE_ID_PATTERN.test(claims.ins)) return { ok: false, status: 401, code: 'invalid_ticket' };
      if (!replay.consume(claims.jti, claims.exp, now())) return { ok: false, status: 401, code: 'ticket_replayed' };
      return {
        ok: true,
        mode: 'ticket',
        identity: { userId: claims.uid, name: claims.name, avatar: claims.av, instanceId: claims.ins },
      };
    } catch (error) {
      if (error instanceof TicketError) {
        return { ok: false, status: 401, code: error.code === 'expired' ? 'ticket_expired' : 'invalid_ticket' };
      }
      throw error;
    }
  }

  if (config.dev) {
    const devUser = url.searchParams.get('devUser');
    if (devUser !== null) {
      if (!isDirectLocalRequest(req)) return { ok: false, status: 403, code: 'dev_mode_loopback_only' };
      const instanceId = url.searchParams.get('instanceId') ?? 'dev-instance';
      if (!DEV_USER_PATTERN.test(devUser) || !INSTANCE_ID_PATTERN.test(instanceId)) {
        return { ok: false, status: 400, code: 'bad_dev_identity' };
      }
      logger.warn(`INSECURE DEV MODE: accepting mock identity "${devUser}" for instance "${instanceId}" without Discord checks`);
      return {
        ok: true,
        mode: 'dev',
        identity: { userId: devUser, name: cleanName(url.searchParams.get('devName'), devUser), avatar: null, instanceId },
      };
    }
  }

  return { ok: false, status: 401, code: 'ticket_required' };
}
