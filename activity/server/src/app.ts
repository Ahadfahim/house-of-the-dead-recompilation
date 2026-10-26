import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createAssetGuard, createGameAssetsRouter, initGameAssets } from './assets';
import type { ServerConfig } from './config';
import {
  AdmissionError,
  INSTANCE_ID_PATTERN,
  InstanceLookupCache,
  assertInstanceMembership,
  exchangeCode,
  fetchDiscordUser,
  type FetchLike,
} from './discord';
import { issueAssetGrant } from './grant';
import type { Logger } from './logger';
import { RateLimiter } from './ratelimit';
import { issueTicket } from './ticket';

export interface AppDeps {
  config: ServerConfig;
  fetchImpl: FetchLike;
  now: () => number;
  logger: Logger;
}

function asString(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : null;
}

function setRuntimeHeaders(res: Response, filePath: string): void {
  // No X-Frame-Options here: Chromium checks SAMEORIGIN against every ancestor, and inside Discord the
  // top frame is discord.com, so it would block the host's own runtime iframe (the Activity page itself
  // is served without it for the same reason).
  if (filePath.endsWith('.wasm')) {
    res.setHeader('Content-Type', 'application/wasm');
  } else if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  }
  if (
    filePath.endsWith('.html') ||
    filePath.endsWith('build-info.js') ||
    filePath.endsWith('BUILD.json')
  ) {
    res.setHeader('Cache-Control', 'no-cache');
  }
}

export function createApp(deps: AppDeps): express.Express {
  const { config, fetchImpl, now, logger } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Admission endpoints reach Discord on every call, so throttle them before any outbound request.
  // The key is the socket peer: X-Forwarded-For is client-controlled and is deliberately not trusted.
  const ipLimiter = new RateLimiter(config.admissionRatePerMinute, 60_000);
  const globalLimiter = new RateLimiter(config.admissionRatePerMinute * 10, 60_000);
  const userLimiter = new RateLimiter(Math.max(5, Math.ceil(config.admissionRatePerMinute / 2)), 60_000);
  const assetGrantLimiter = new RateLimiter(Math.max(5, Math.ceil(config.admissionRatePerMinute / 2)), 60_000);
  const instanceCache = new InstanceLookupCache(config.instanceCacheMs);
  const throttle = (req: Request, _res: Response, next: NextFunction): void => {
    const t = now();
    if (!ipLimiter.allow(req.socket.remoteAddress ?? 'unknown', t) || !globalLimiter.allow('all', t)) {
      next(new AdmissionError(429, 'rate_limited', 'Too many requests'));
      return;
    }
    next();
  };

  // Hosted game data is mounted before the JSON API so it keeps its own caching headers. Every
  // request (manifest, files, HEAD, ranges, conditionals) passes the asset-grant guard first.
  const gameAssets = initGameAssets(config.gamePackDir, logger);
  app.use('/api/game-assets', createAssetGuard({ config, state: gameAssets, now }), createGameAssetsRouter(gameAssets));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use(express.json({ limit: '16kb' }));

  api.get('/config', (_req, res) => {
    res.json({ clientId: config.discord?.clientId ?? null, dev: config.dev });
  });

  // Exchange the OAuth code for an access token. Only this server holds the client secret.
  api.post('/token', throttle, async (req: Request, res: Response) => {
    if (config.discord === null) throw new AdmissionError(503, 'discord_not_configured', 'Discord credentials are not configured');
    const code = asString((req.body as Record<string, unknown> | undefined)?.code, 512);
    if (code === null) throw new AdmissionError(400, 'bad_request', 'Missing code');
    const accessToken = await exchangeCode(fetchImpl, config.discordApiBase, config.discord, code);
    res.json({ access_token: accessToken });
  });

  // Shared admission: the access token must belong to THIS application (identify scope), the user
  // must be rate-allowed, and must currently be a participant of the claimed activity instance.
  // Nothing is taken on trust from the client except the opaque token and the instance ID to check.
  const admit = async (req: Request, limiter: RateLimiter) => {
    if (config.discord === null) throw new AdmissionError(503, 'discord_not_configured', 'Discord credentials are not configured');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const accessToken = asString(body.access_token, 2048);
    const instanceId = asString(body.instance_id, 128);
    if (accessToken === null || instanceId === null || !INSTANCE_ID_PATTERN.test(instanceId)) {
      throw new AdmissionError(400, 'bad_request', 'Missing or malformed access_token / instance_id');
    }
    const user = await fetchDiscordUser(fetchImpl, config.discordApiBase, config.discord.clientId, accessToken);
    if (!limiter.allow(user.id, now())) throw new AdmissionError(429, 'rate_limited', 'Too many requests');
    const lookupAt = now();
    await assertInstanceMembership(fetchImpl, config.discordApiBase, config.discord, instanceId, user.id, {
      cache: instanceCache,
      now: lookupAt,
    });
    return { user, instanceId };
  };

  // Verify identity and instance membership, then mint a short-lived single-use WS ticket.
  api.post('/session', throttle, async (req: Request, res: Response) => {
    const { user, instanceId } = await admit(req, userLimiter);
    const { ticket, claims } = issueTicket(
      config.ticketSecret,
      { app: config.appId, ins: instanceId, uid: user.id, name: user.name, av: user.avatar },
      config.ticketTtlMs,
      now(),
    );
    logger.info(`issued session ticket for user ${user.id} in instance ${instanceId}`);
    res.json({ ticket, expires_at: claims.exp, user: { id: user.id, name: user.name, avatar: user.avatar } });
  });

  // Same admission, separate credential: a short-lived grant for /api/game-assets, sent only in an
  // Authorization header. Renewals have their own per-user budget so a download cannot starve /session.
  api.post('/assets/grant', throttle, async (req: Request, res: Response) => {
    const { user, instanceId } = await admit(req, assetGrantLimiter);
    const pack = gameAssets.pack;
    if (pack === null) {
      const problem = gameAssets.problem!;
      throw new AdmissionError(problem.status, problem.code, problem.message);
    }
    const { grant, claims } = issueAssetGrant(
      config.ticketSecret,
      { app: config.appId, ins: instanceId, uid: user.id, ver: pack.manifest.version },
      config.assetGrantTtlMs,
      now(),
    );
    logger.info(`issued game data grant for user ${user.id} in instance ${instanceId}`);
    res.json({ grant, expires_at: claims.exp, ttl_ms: claims.exp - claims.iat, version: claims.ver });
  });

  api.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use('/api', api);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  const runtimeDistDir = config.runtimeDistDir ?? null;
  if (runtimeDistDir !== null) {
    app.use(
      '/runtime/berrry',
      express.static(path.join(runtimeDistDir, 'berrry'), {
        index: 'index.html',
        setHeaders: setRuntimeHeaders,
      }),
    );
    app.use(
      '/runtime/hod1',
      express.static(path.join(runtimeDistDir, 'hod1'), {
        index: 'index.js',
        setHeaders: setRuntimeHeaders,
      }),
    );
  }
  app.use('/runtime', (_req, res) => {
    res.status(404).json({
      error: 'runtime_not_built',
      message: 'Original HOD1 runtime bundle is not staged in runtime/dist. Run bash scripts/build-runtime.sh first.',
    });
  });

  const staticDir = config.staticDir;
  if (staticDir !== null && fs.existsSync(path.join(staticDir, 'index.html'))) {
    app.use(
      express.static(staticDir, {
        index: 'index.html',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AdmissionError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    const status = (err as { status?: number } | null)?.status;
    if (status === 400 || status === 413) {
      res.status(status).json({ error: 'bad_request', message: 'Malformed request body' });
      return;
    }
    logger.error('unhandled request error', err);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
