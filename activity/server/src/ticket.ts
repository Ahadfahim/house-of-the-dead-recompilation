import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived session ticket: base64url(JSON claims) + "." + base64url(HMAC-SHA256).
 * Bound to (application ID, activity instance ID, Discord user ID). Single use:
 * the WebSocket upgrade consumes the ticket ID, so a leaked URL cannot be replayed.
 */
export interface TicketClaims {
  /** Application ID. */
  app: string;
  /** Activity instance ID (room key). */
  ins: string;
  /** Discord user ID. */
  uid: string;
  name: string;
  av: string | null;
  /** Issued at / expires at, epoch milliseconds. */
  iat: number;
  exp: number;
  /** Unique ticket ID for replay protection. */
  jti: string;
}

export type TicketErrorCode = 'malformed' | 'bad_signature' | 'expired' | 'wrong_app' | 'replayed';

export class TicketError extends Error {
  readonly code: TicketErrorCode;
  constructor(code: TicketErrorCode, message: string) {
    super(message);
    this.name = 'TicketError';
    this.code = code;
  }
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function sign(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(body, 'ascii').digest();
}

export interface TicketSubject {
  app: string;
  ins: string;
  uid: string;
  name: string;
  av: string | null;
}

export function issueTicket(
  secret: Buffer,
  subject: TicketSubject,
  ttlMs: number,
  nowMs: number,
): { ticket: string; claims: TicketClaims } {
  const claims: TicketClaims = {
    ...subject,
    iat: nowMs,
    exp: nowMs + ttlMs,
    jti: randomBytes(12).toString('base64url'),
  };
  const body = b64url(JSON.stringify(claims));
  return { ticket: `${body}.${b64url(sign(secret, body))}`, claims };
}

function isClaims(v: unknown): v is TicketClaims {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.app === 'string' &&
    typeof c.ins === 'string' &&
    typeof c.uid === 'string' &&
    typeof c.name === 'string' &&
    (c.av === null || typeof c.av === 'string') &&
    typeof c.iat === 'number' &&
    typeof c.exp === 'number' &&
    typeof c.jti === 'string'
  );
}

export function verifyTicket(
  secret: Buffer,
  ticket: string,
  nowMs: number,
  expectedApp?: string,
): TicketClaims {
  if (typeof ticket !== 'string' || ticket.length > 2048) throw new TicketError('malformed', 'bad ticket');
  const parts = ticket.split('.');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') throw new TicketError('malformed', 'bad ticket');
  const [body, mac] = parts as [string, string];
  const expected = sign(secret, body);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new TicketError('bad_signature', 'ticket signature mismatch');
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new TicketError('malformed', 'ticket body is not JSON');
  }
  if (!isClaims(claims)) throw new TicketError('malformed', 'ticket claims are invalid');
  if (nowMs >= claims.exp) throw new TicketError('expired', 'ticket expired');
  if (expectedApp !== undefined && claims.app !== expectedApp) throw new TicketError('wrong_app', 'ticket is for another app');
  return claims;
}

/** Remembers consumed ticket IDs until the ticket would have expired anyway. */
export class TicketReplayGuard {
  private readonly seen = new Map<string, number>();

  /** Returns true the first time a ticket ID is consumed, false afterwards. */
  consume(jti: string, expMs: number, nowMs: number): boolean {
    this.prune(nowMs);
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, expMs);
    return true;
  }

  private prune(nowMs: number): void {
    for (const [jti, exp] of this.seen) {
      if (exp <= nowMs) this.seen.delete(jti);
    }
  }

  get size(): number {
    return this.seen.size;
  }
}
