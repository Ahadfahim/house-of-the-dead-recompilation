import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { HEADER_SIZE } from '@hod1/shared';
import { createApp } from './app';
import { authenticateUpgrade } from './auth';
import type { ServerConfig } from './config';
import type { FetchLike } from './discord';
import { RoomHub } from './hub';
import { consoleLogger, type Logger } from './logger';
import { TicketReplayGuard } from './ticket';

export interface ServerDeps {
  fetchImpl?: FetchLike;
  now?: () => number;
  logger?: Logger;
}

export interface RunningServer {
  host: string;
  port: number;
  hub: RoomHub;
  close(): Promise<void>;
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error',
};

function rejectUpgrade(socket: Duplex, status: number, code: string): void {
  const text = STATUS_TEXT[status] ?? 'Error';
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(code)}\r\n\r\n${code}`,
  );
  socket.destroy();
}

export async function startServer(config: ServerConfig, deps: ServerDeps = {}): Promise<RunningServer> {
  const logger = deps.logger ?? consoleLogger;
  const now = deps.now ?? Date.now;
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((input, init) => fetch(input, init));

  if (config.dev) {
    logger.warn(
      'INSECURE DEV MODE (HOD1_DEV=1): Discord identity and instance checks are bypassed; mock identities from query params are trusted. Listening on localhost only.',
    );
  } else if (config.ticketSecretEphemeral) {
    logger.warn('HOD1_TICKET_SECRET is not set: using a random per-process secret (tickets do not survive restarts).');
  }

  const hub = new RoomHub({
    backpressure: config.backpressure,
    media: config.media,
    maxRooms: config.maxRooms,
    maxRoomMembers: config.maxRoomMembers,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    helloTimeoutMs: config.helloTimeoutMs,
    logger,
    now,
  });
  const replay = new TicketReplayGuard();
  const app = createApp({ config, fetchImpl, now, logger });
  const httpServer = http.createServer(app);
  // ws rejects (1009) any frame above this before buffering it, for every socket including non-hosts.
  const { maxVideoChunkBytes, maxAudioChunkBytes, maxConfigBytes } = config.media;
  const maxFramePayload = Math.max(maxVideoChunkBytes, maxAudioChunkBytes, maxConfigBytes);
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFramePayload + HEADER_SIZE });

  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'bad_url');
      return;
    }
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'not_found');
      return;
    }
    const auth = authenticateUpgrade(req, url, { config, now, replay, logger });
    if (!auth.ok) {
      rejectUpgrade(socket, auth.status, auth.code);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, auth.identity));
  });

  hub.start();
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.port;

  return {
    host: config.host,
    port,
    hub,
    close: () =>
      new Promise<void>((resolve) => {
        hub.closeAll();
        wss.close();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      }),
  };
}
