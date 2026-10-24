import { CloseCode, MessageType, PROTOCOL_VERSION, decodeMessage, encodeJsonMessage, encodeMessage, type Message } from '@hod1/shared';

export type ConnState = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** Thrown by getUrl() when retrying cannot help (for example the server refused admission). */
export class FatalConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalConnectionError';
  }
}

export interface ConnectionOptions {
  /** Produce a fresh WebSocket URL. Called for every attempt so each reconnect gets a new ticket. */
  getUrl: () => Promise<string>;
  hello: () => { hasRuntime: boolean; runtimeLabel?: string };
  onMessage: (message: Message) => void;
  onState: (state: ConnState, detail?: string) => void;
}

const FATAL_CLOSE_CODES = new Set<number>([CloseCode.BadMessage, CloseCode.Replaced, CloseCode.RoomFull]);
const PING_INTERVAL_MS = 2000;

/** WebSocket wrapper: binary frames, hello on open, ping/RTT, reconnect with a fresh ticket. */
export class Connection {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingSeq = 0;
  private smoothedRtt: number | null = null;

  constructor(private readonly opts: ConnectionOptions) {}

  get rtt(): number | null {
    return this.smoothedRtt;
  }

  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  start(): void {
    void this.open();
  }

  send(frame: Uint8Array): boolean {
    if (!this.isOpen) return false;
    this.ws!.send(frame);
    return true;
  }

  close(): void {
    this.stopped = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.ws?.close(1000, 'client closing');
    this.ws = null;
    this.opts.onState('closed', 'closed by client');
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    this.opts.onState(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let url: string;
    try {
      url = await this.opts.getUrl();
    } catch (error) {
      if (error instanceof FatalConnectionError) {
        this.stopped = true;
        this.opts.onState('closed', error.message);
        return;
      }
      this.scheduleRetry((error as Error).message);
      return;
    }
    if (this.stopped) return;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      const hello = this.opts.hello();
      // The callback may synchronously announce host media. The server rejects every
      // non-Hello frame until it has accepted Hello, so put it on the wire first.
      ws.send(encodeJsonMessage(MessageType.Hello, { protocol: PROTOCOL_VERSION, ...hello }));
      this.opts.onState('open');
      this.startPing();
    };
    ws.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
      if (typeof event.data === 'string') return;
      let message: Message;
      try {
        message = decodeMessage(event.data);
      } catch {
        return; // ignore a malformed frame rather than tearing the session down
      }
      if (message.type === MessageType.Pong) {
        const sample = (performance.now() - message.timestamp + 0x100000000) % 0x100000000;
        if (sample < 60_000) this.smoothedRtt = this.smoothedRtt === null ? sample : this.smoothedRtt * 0.7 + sample * 0.3;
        return;
      }
      this.opts.onMessage(message);
    };
    ws.onclose = (event) => {
      if (this.ws === ws) this.ws = null;
      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.stopped) return;
      if (FATAL_CLOSE_CODES.has(event.code)) {
        this.stopped = true;
        this.opts.onState('closed', closeReason(event.code, event.reason));
        return;
      }
      this.scheduleRetry(closeReason(event.code, event.reason));
    };
    ws.onerror = () => {
      // onclose follows and drives the retry.
    };
  }

  private scheduleRetry(reason: string): void {
    if (this.stopped) return;
    this.attempt++;
    const delay = Math.min(8000, 500 * 2 ** Math.min(this.attempt - 1, 4));
    this.opts.onState('reconnecting', `${reason} (retry in ${Math.round(delay / 100) / 10}s)`);
    this.retryTimer = setTimeout(() => void this.open(), delay);
  }

  private startPing(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    const ping = (): void => {
      this.send(encodeMessage({ type: MessageType.Ping, seq: ++this.pingSeq, timestamp: Math.round(performance.now()) }));
    };
    ping();
    this.pingTimer = setInterval(ping, PING_INTERVAL_MS);
  }
}

function closeReason(code: number, reason: string): string {
  switch (code) {
    case CloseCode.Replaced:
      return 'this account connected from another tab';
    case CloseCode.RoomFull:
      return 'the room is full';
    case CloseCode.BadMessage:
      return `protocol error${reason ? ` (${reason})` : ''}`;
    case CloseCode.TooSlow:
      return 'connection too slow for the stream';
    default:
      return reason || `closed (${code})`;
  }
}
