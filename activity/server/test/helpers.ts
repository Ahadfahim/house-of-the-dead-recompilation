import WebSocket from 'ws';
import {
  FLAG_KEYFRAME,
  MessageType,
  PROTOCOL_VERSION,
  decodeJsonPayload,
  decodeMessage,
  encodeJsonMessage,
  encodeMessage,
  type Message,
} from '@hod1/shared';

export interface Received {
  message: Message;
  /** Independent copy of the raw frame as it arrived. */
  frame: Uint8Array;
}

/** Minimal ws client that records every frame it receives. */
export class TestClient {
  readonly received: Received[] = [];
  closeInfo: { code: number; reason: string } | null = null;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) return;
      const frame = new Uint8Array(data);
      this.received.push({ message: decodeMessage(frame), frame });
    });
    ws.on('close', (code, reason) => {
      this.closeInfo = { code, reason: reason.toString() };
    });
    ws.on('error', () => undefined);
  }

  static async connect(url: string): Promise<TestClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
    return new TestClient(ws);
  }

  send(frame: Uint8Array): void {
    this.ws.send(frame, { binary: true });
  }

  hello(hasRuntime: boolean, runtimeLabel?: string): void {
    this.send(
      encodeJsonMessage(MessageType.Hello, {
        protocol: PROTOCOL_VERSION,
        hasRuntime,
        ...(runtimeLabel !== undefined ? { runtimeLabel } : {}),
      }),
    );
  }

  ofType(type: number): Received[] {
    return this.received.filter((r) => r.message.type === type);
  }

  json(received: Received): unknown {
    return decodeJsonPayload(received.message);
  }

  async waitUntil(condition: () => boolean, timeoutMs = 3000, what = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) {
        const types = this.received.map((r) => r.message.type).join(',');
        throw new Error(`timed out waiting for ${what}; received types [${types}]`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Resolve with the first received frame (past or future) matching the predicate. */
  async waitFor(predicate: (r: Received) => boolean, timeoutMs = 3000): Promise<Received> {
    await this.waitUntil(() => this.received.some(predicate), timeoutMs, 'a matching frame');
    return this.received.find(predicate) as Received;
  }

  /** Resolve with the count-th (1-based) received frame of a type. */
  async waitForType(type: number, count = 1, timeoutMs = 3000): Promise<Received> {
    await this.waitUntil(() => this.ofType(type).length >= count, timeoutMs, `message type ${type} x${count}`);
    return this.ofType(type)[count - 1] as Received;
  }

  async waitForClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    await this.waitUntil(() => this.closeInfo !== null, timeoutMs, 'close');
    return this.closeInfo as { code: number; reason: string };
  }

  close(): void {
    this.ws.close();
  }
}

/** Attempt a WebSocket upgrade that should be refused; resolves with the HTTP status and body. */
export async function expectRejected(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => {
      ws.close();
      reject(new Error('upgrade unexpectedly succeeded'));
    });
    ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    ws.once('error', () => undefined);
  });
}

export function videoChunk(seq: number, key: boolean, size = 64): Uint8Array {
  return encodeMessage({
    type: MessageType.VideoChunk,
    flags: key ? FLAG_KEYFRAME : 0,
    seq,
    timestamp: seq * 33,
    payload: new Uint8Array(size).fill(seq & 0xff),
  });
}

export function audioChunk(seq: number, size = 40): Uint8Array {
  return encodeMessage({
    type: MessageType.AudioChunk,
    seq,
    timestamp: seq * 20,
    payload: new Uint8Array(size).fill((seq + 100) & 0xff),
  });
}

export const VIDEO_CONFIG = { codec: 'vp8', width: 640, height: 480, frameRate: 30 };
export const AUDIO_CONFIG = { codec: 'opus', sampleRate: 48000, channels: 2 };
