import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived hosted-game-data grant: "hod1g1." + base64url(JSON claims) + "." + base64url(HMAC-SHA256).
 *
 * It authorizes reading /api/game-assets/* through an `Authorization: Bearer` header and is
 * deliberately NOT interchangeable with a WebSocket session ticket:
 *  - the MAC is keyed over a purpose-prefixed message, so a ticket (or any other token signed
 *    with the same server secret) never verifies as a grant and a grant never verifies as a ticket;
 *  - the claims carry an explicit purpose and the pack version they were issued for;
 *  - it is multi-use until it expires (a download is many requests), unlike the single-use ticket.
 *
 * Grants live in client memory only. They are issued after the same Discord OAuth / application /
 * activity-instance admission as session tickets, and are bound to (application, instance, user, pack).
 * They are not DRM and not an entitlement: they only prove "an admitted participant asked recently".
 */
export const GRANT_PURPOSE = 'assets';
const GRANT_PREFIX = 'hod1g1';
const MAC_DOMAIN = 'hod1/asset-grant/v1\n';
const MAX_GRANT_LENGTH = 1024;

export interface GrantClaims {
  pur: typeof GRANT_PURPOSE;
  /** Application ID. */
  app: string;
  /** Activity instance ID. */
  ins: string;
  /** Discord user ID. */
  uid: string;
  /** Game pack version the grant was issued for. */
  ver: string;
  /** Issued at / expires at, epoch milliseconds. */
  iat: number;
  exp: number;
  jti: string;
}

export type GrantErrorCode =
  | 'grant_missing'
  | 'grant_malformed'
  | 'grant_bad_signature'
  | 'grant_expired'
  | 'grant_wrong_purpose'
  | 'grant_wrong_app'
  | 'grant_wrong_pack';

export class GrantError extends Error {
  readonly code: GrantErrorCode;
  constructor(code: GrantErrorCode, message: string) {
    super(message);
    this.name = 'GrantError';
    this.code = code;
  }
}

export interface GrantSubject {
  app: string;
  ins: string;
  uid: string;
  ver: string;
}

function sign(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(MAC_DOMAIN, 'ascii').update(body, 'ascii').digest();
}

export function issueAssetGrant(
  secret: Buffer,
  subject: GrantSubject,
  ttlMs: number,
  nowMs: number,
): { grant: string; claims: GrantClaims } {
  const claims: GrantClaims = {
    pur: GRANT_PURPOSE,
    ...subject,
    iat: nowMs,
    exp: nowMs + ttlMs,
    jti: randomBytes(12).toString('base64url'),
  };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return { grant: `${GRANT_PREFIX}.${body}.${sign(secret, body).toString('base64url')}`, claims };
}

function isClaims(v: unknown): v is GrantClaims {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.pur === 'string' &&
    typeof c.app === 'string' &&
    typeof c.ins === 'string' &&
    typeof c.uid === 'string' &&
    typeof c.ver === 'string' &&
    typeof c.iat === 'number' &&
    typeof c.exp === 'number' &&
    typeof c.jti === 'string'
  );
}

export interface GrantExpectation {
  app: string;
  ver: string;
}

/** Verify signature, purpose, expiry, application and pack version. Throws GrantError. */
export function verifyAssetGrant(secret: Buffer, grant: string, nowMs: number, expected: GrantExpectation): GrantClaims {
  if (typeof grant !== 'string' || grant.length === 0 || grant.length > MAX_GRANT_LENGTH) {
    throw new GrantError('grant_malformed', 'malformed grant');
  }
  const parts = grant.split('.');
  if (parts.length !== 3 || parts[0] !== GRANT_PREFIX || parts[1] === '' || parts[2] === '') {
    throw new GrantError('grant_malformed', 'malformed grant');
  }
  const [, body, mac] = parts as [string, string, string];
  const wanted = sign(secret, body);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    throw new GrantError('grant_bad_signature', 'grant signature mismatch');
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new GrantError('grant_malformed', 'grant body is not JSON');
  }
  if (!isClaims(claims)) throw new GrantError('grant_malformed', 'grant claims are invalid');
  if (claims.pur !== GRANT_PURPOSE) throw new GrantError('grant_wrong_purpose', 'token is not an asset grant');
  if (nowMs >= claims.exp) throw new GrantError('grant_expired', 'grant expired');
  if (claims.app !== expected.app) throw new GrantError('grant_wrong_app', 'grant is for another application');
  if (claims.ver !== expected.ver) throw new GrantError('grant_wrong_pack', 'grant is for another game data version');
  return claims;
}

/** Extract the token from an `Authorization: Bearer <token>` header value. */
export function parseBearer(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer ([^\s]+)$/i.exec(header.trim());
  return match === null ? null : match[1]!;
}
