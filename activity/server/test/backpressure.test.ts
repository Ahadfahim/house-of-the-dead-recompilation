import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CloseCode,
  FLAG_KEYFRAME,
  MessageType,
  decodeMessage,
  encodeJsonMessage,
  encodeMessage,
  PROTOCOL_VERSION,
  type Message,
} from '@hod1/shared';
import { decideRelay, newMediaState, type BackpressureConfig } from '../src/backpressure';
import { loadConfig, type MediaLimits } from '../src/config';
import { RoomHub } from '../src/hub';
import { silentLogger } from '../src/logger';
import { AUDIO_CONFIG, VIDEO_CONFIG, audioChunk, videoChunk } from './helpers';

const cfg: BackpressureConfig = {
  dropThresholdBytes: 1000,
  audioDropThresholdBytes: 8000,
  hardLimitBytes: 100_000,
  keyframeRetryMs: 1000,
};

describe('backpressure policy', () => {
  it('drops delta frames above the threshold, keeps keyframes, and asks for a keyframe', () => {
    const state = newMediaState();
    state.needsKeyframe = false;
    expect(decideRelay(cfg, state, 'delta', 500, 0)).toEqual({ action: 'send', requestKeyframe: false });

    // Above the threshold: delta dropped, host asked for a keyframe.
    expect(decideRelay(cfg, state, 'delta', 5000, 10)).toEqual({ action: 'drop', requestKeyframe: true });
    expect(state.needsKeyframe).toBe(true);

    // A keyframe is kept even while the socket is still backed up.
    expect(decideRelay(cfg, state, 'keyframe', 5000, 20)).toEqual({ action: 'send', requestKeyframe: false });
    expect(state.needsKeyframe).toBe(false);

    // Deltas flow again once the buffer has drained.
    expect(decideRelay(cfg, state, 'delta', 100, 30)).toEqual({ action: 'send', requestKeyframe: false });
    expect(state.droppedVideo).toBe(1);
  });

  it('drops every later delta after one drop until a keyframe arrives, even if the buffer drained', () => {
    const state = newMediaState();
    state.needsKeyframe = false;
    decideRelay(cfg, state, 'delta', 5000, 0);
    expect(decideRelay(cfg, state, 'delta', 0, 5)).toMatchObject({ action: 'drop' });
    expect(decideRelay(cfg, state, 'delta', 0, 10)).toMatchObject({ action: 'drop' });
    expect(state.droppedVideo).toBe(3);
  });

  it('rate-limits repeated keyframe requests for a waiting client and retries after the interval', () => {
    const state = newMediaState();
    state.needsKeyframe = false;
    expect(decideRelay(cfg, state, 'delta', 5000, 0).requestKeyframe).toBe(true);
    expect(decideRelay(cfg, state, 'delta', 5000, 500).requestKeyframe).toBe(false);
    expect(decideRelay(cfg, state, 'delta', 5000, 999).requestKeyframe).toBe(false);
    expect(decideRelay(cfg, state, 'delta', 5000, 1000).requestKeyframe).toBe(true);
  });

  it('makes a fresh client wait for a keyframe before any delta is forwarded', () => {
    const state = newMediaState();
    expect(state.needsKeyframe).toBe(true);
    expect(decideRelay(cfg, state, 'delta', 0, 0)).toEqual({ action: 'drop', requestKeyframe: true });
    expect(decideRelay(cfg, state, 'keyframe', 0, 1)).toMatchObject({ action: 'send' });
    expect(decideRelay(cfg, state, 'delta', 0, 2)).toMatchObject({ action: 'send' });
  });

  it('uses a higher threshold for audio and never requests keyframes for it', () => {
    const state = newMediaState();
    expect(decideRelay(cfg, state, 'audio', 5000, 0)).toEqual({ action: 'send', requestKeyframe: false });
    expect(decideRelay(cfg, state, 'audio', 9000, 0)).toEqual({ action: 'drop', requestKeyframe: false });
    expect(state.droppedAudio).toBe(1);
    expect(state.needsKeyframe).toBe(true); // audio drops do not disturb video state
  });

  it('always forwards control messages but disconnects clients above the hard limit', () => {
    const state = newMediaState();
    expect(decideRelay(cfg, state, 'control', 50_000, 0)).toEqual({ action: 'send', requestKeyframe: false });
    for (const kind of ['control', 'keyframe', 'delta', 'audio'] as const) {
      expect(decideRelay(cfg, state, kind, 100_001, 0)).toEqual({ action: 'disconnect', requestKeyframe: false });
    }
  });
});

/** Stand-in for a ws WebSocket whose buffered amount the test controls. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  closeInfo: { code: number; reason: string } | null = null;

  send(data: Uint8Array, _opts?: unknown, cb?: (error?: Error) => void): void {
    this.sent.push(new Uint8Array(data));
    cb?.();
  }
  ping(): void {}
  close(code: number, reason: string): void {
    this.closeInfo = { code, reason };
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.readyState = 3;
    this.emit('close');
  }
  receive(frame: Uint8Array): void {
    this.emit('message', Buffer.from(frame), true);
  }
  messages(type?: number): Message[] {
    const all = this.sent.map((f) => decodeMessage(f));
    return type === undefined ? all : all.filter((m) => m.type === type);
  }
  asWs(): WebSocket {
    return this as unknown as WebSocket;
  }
}

const media: MediaLimits = {
  maxVideoChunkBytes: 20_000, // hard limit / 5, as the real config keeps caps well below hardLimit / 2
  maxAudioChunkBytes: 2000,
  maxConfigBytes: 4000,
  hostBytesPerSecond: 40_000,
  hostBurstBytes: 40_000,
};

describe('keyframe backpressure', () => {
  it('forwards a keyframe while the buffer is below half the hard limit', () => {
    const state = newMediaState();
    expect(decideRelay(cfg, state, 'keyframe', 50_000, 0)).toEqual({ action: 'send', requestKeyframe: false });
    expect(state.needsKeyframe).toBe(false);
  });

  it('drops a keyframe once the buffer is above half the hard limit and keeps waiting for the next', () => {
    const state = newMediaState();
    expect(decideRelay(cfg, state, 'keyframe', 50_001, 0)).toEqual({ action: 'drop', requestKeyframe: true });
    expect(state.needsKeyframe).toBe(true);
    // Retries are rate limited like delta-drop requests.
    expect(decideRelay(cfg, state, 'keyframe', 50_001, 10)).toEqual({ action: 'drop', requestKeyframe: false });
  });

  it('does not let an always-keyframe host grow a stalled viewer to the hard limit', () => {
    const state = newMediaState();
    let buffered = 0;
    for (let i = 0; i < 100; i++) {
      const d = decideRelay(cfg, state, 'keyframe', buffered, i);
      expect(d.action).not.toBe('disconnect');
      if (d.action === 'send') buffered += 20_000; // viewer never drains
    }
    expect(buffered).toBeLessThanOrEqual(cfg.hardLimitBytes);
  });
});

describe('hub media relay under backpressure', () => {
  let hub: RoomHub | null = null;
  afterEach(() => hub?.closeAll());

  function setup(mediaLimits: MediaLimits = media, backpressure: BackpressureConfig = cfg): {
    host: FakeSocket;
    guest: FakeSocket;
    spectator: FakeSocket;
    join: (userId: string, hasRuntime: boolean) => FakeSocket;
    advance: (ms: number) => void;
  } {
    let clock = 1_000_000;
    hub = new RoomHub({
      backpressure,
      media: mediaLimits,
      maxRooms: 10,
      maxRoomMembers: 10,
      heartbeatIntervalMs: 60_000,
      helloTimeoutMs: 60_000,
      logger: silentLogger,
      now: () => clock,
    });
    const join = (userId: string, hasRuntime: boolean): FakeSocket => {
      const socket = new FakeSocket();
      hub!.attach(socket.asWs(), { userId, name: userId, avatar: null, instanceId: 'room' });
      socket.receive(encodeJsonMessage(MessageType.Hello, { protocol: PROTOCOL_VERSION, hasRuntime }));
      return socket;
    };
    const host = join('host', true);
    const guest = join('guest', false);
    const spectator = join('spectator', false);
    host.receive(encodeJsonMessage(MessageType.VideoConfig, VIDEO_CONFIG));
    host.receive(encodeJsonMessage(MessageType.AudioConfig, AUDIO_CONFIG));
    clock += 1000;
    return { host, guest, spectator, join, advance: (ms) => (clock += ms) };
  }

  const videoSeqs = (s: FakeSocket): number[] => s.messages(MessageType.VideoChunk).map((m) => m.seq);

  it('gives late joiners the cached configs and asks the host for a keyframe', () => {
    const { host, guest, join, advance } = setup();
    expect(guest.messages(MessageType.VideoConfig)).toHaveLength(1);
    expect(guest.messages(MessageType.AudioConfig)).toHaveLength(1);
    const before = host.messages(MessageType.KeyframeRequest).length;
    advance(500);
    const late = join('late', false);
    expect(late.messages(MessageType.VideoConfig)).toHaveLength(1);
    expect(late.messages(MessageType.AudioConfig)).toHaveLength(1);
    expect(host.messages(MessageType.KeyframeRequest)).toHaveLength(before + 1);
    // The late joiner cannot decode deltas until a keyframe reaches it.
    host.receive(videoChunk(1, false));
    expect(late.messages(MessageType.VideoChunk)).toHaveLength(0);
    host.receive(videoChunk(2, true));
    expect(late.messages(MessageType.VideoChunk).map((m) => m.seq)).toEqual([2]);
  });

  it('drops deltas for a slow client only, keeps keyframes, and requests a keyframe from the host', () => {
    const { host, guest, spectator, advance } = setup();
    const kfRequestsBefore = host.messages(MessageType.KeyframeRequest).length;

    host.receive(videoChunk(1, true));
    host.receive(videoChunk(2, false));
    expect(videoSeqs(guest)).toEqual([1, 2]);

    // The guest's socket backs up; the spectator stays healthy.
    guest.bufferedAmount = 5000;
    advance(1000);
    host.receive(videoChunk(3, false));
    host.receive(videoChunk(4, false));
    expect(videoSeqs(guest)).toEqual([1, 2]); // 3 and 4 dropped
    expect(videoSeqs(spectator)).toEqual([1, 2, 3, 4]);
    const kfRequests = host.messages(MessageType.KeyframeRequest).length - kfRequestsBefore;
    expect(kfRequests).toBe(1);

    // Buffer drains but the guest still lacks frames 3-4: deltas stay dropped until a keyframe.
    guest.bufferedAmount = 0;
    host.receive(videoChunk(5, false));
    expect(videoSeqs(guest)).toEqual([1, 2]);

    // Keyframes get through even when the socket is still backed up.
    guest.bufferedAmount = 5000;
    host.receive(videoChunk(6, true));
    expect(videoSeqs(guest)).toEqual([1, 2, 6]);
    expect(guest.messages(MessageType.VideoChunk).at(-1)!.flags & FLAG_KEYFRAME).toBe(FLAG_KEYFRAME);

    guest.bufferedAmount = 0;
    host.receive(videoChunk(7, false));
    expect(videoSeqs(guest)).toEqual([1, 2, 6, 7]);
  });

  it('drops audio only above the audio threshold and disconnects clients above the hard limit', () => {
    const { host, guest, spectator } = setup();
    host.receive(audioChunk(1));
    guest.bufferedAmount = 5000; // above the video threshold, below the audio threshold
    host.receive(audioChunk(2));
    guest.bufferedAmount = 9000;
    host.receive(audioChunk(3));
    expect(guest.messages(MessageType.AudioChunk).map((m) => m.seq)).toEqual([1, 2]);
    expect(spectator.messages(MessageType.AudioChunk).map((m) => m.seq)).toEqual([1, 2, 3]);

    guest.bufferedAmount = 200_000;
    host.receive(audioChunk(4));
    expect(guest.closeInfo?.code).toBe(CloseCode.TooSlow);
    expect(spectator.closeInfo).toBeNull();
  });

  it('never relays media from a non-host and tells the sender once', () => {
    const { host, guest, spectator } = setup();
    guest.receive(videoChunk(9, true));
    guest.receive(audioChunk(9));
    guest.receive(encodeMessage({ type: MessageType.VideoConfig, payload: new TextEncoder().encode('{}') }));
    expect(host.messages(MessageType.VideoChunk)).toHaveLength(0);
    expect(spectator.messages(MessageType.VideoChunk)).toHaveLength(0);
    expect(guest.messages(MessageType.Error)).toHaveLength(1);
  });

  it('rejects oversized chunks without relaying them or disconnecting a draining viewer', () => {
    const { host, guest } = setup();
    host.receive(videoChunk(1, true));
    // Larger than the per-type cap: the review's "5 MiB keyframe" scenario scaled to this config.
    host.receive(videoChunk(2, true, media.maxVideoChunkBytes + 1));
    host.receive(audioChunk(3, media.maxAudioChunkBytes + 1));
    host.receive(audioChunk(4));
    expect(videoSeqs(guest)).toEqual([1]);
    expect(guest.messages(MessageType.AudioChunk).map((m) => m.seq)).toEqual([4]);
    expect(guest.closeInfo).toBeNull();
    const errors = host.messages(MessageType.Error);
    expect(errors).toHaveLength(1); // told once
    expect(new TextDecoder().decode(errors[0]!.payload)).toContain('media_too_large');
  });

  it('accepts a maximal keyframe followed by audio for a normally draining viewer', () => {
    const { host, guest, advance } = setup();
    host.receive(videoChunk(1, true, media.maxVideoChunkBytes));
    guest.bufferedAmount = 5000; // draining: below the audio threshold
    advance(100);
    host.receive(audioChunk(2));
    expect(guest.closeInfo).toBeNull();
    expect(videoSeqs(guest)).toEqual([1]);
    expect(guest.messages(MessageType.AudioChunk).map((m) => m.seq)).toEqual([2]);
  });

  it('bounds the host media byte rate and makes viewers wait for a keyframe after a dropped video frame', () => {
    const { host, guest, advance } = setup();
    // Burst budget is 40 kB: two ~18 kB keyframes fit, the third does not.
    host.receive(videoChunk(1, true, 18_000));
    host.receive(videoChunk(2, true, 18_000));
    host.receive(videoChunk(3, true, 18_000));
    expect(videoSeqs(guest)).toEqual([1, 2]);
    expect(host.messages(MessageType.Error)).toHaveLength(1);
    // After the bucket refills the stream resumes, but only at a keyframe.
    advance(2000);
    host.receive(videoChunk(4, false));
    expect(videoSeqs(guest)).toEqual([1, 2]);
    host.receive(videoChunk(5, true, 1000));
    expect(videoSeqs(guest)).toEqual([1, 2, 5]);
  });

  describe('with the default configuration', () => {
    const real = loadConfig({ HOD1_DEV: '1' });

    it('keeps every media cap well below half the hard limit', () => {
      const { maxVideoChunkBytes, maxAudioChunkBytes, maxConfigBytes } = real.media;
      expect(Math.max(maxVideoChunkBytes, maxAudioChunkBytes, maxConfigBytes)).toBeLessThanOrEqual(real.backpressure.hardLimitBytes / 4);
      expect(real.media.hostBurstBytes).toBeGreaterThanOrEqual(maxVideoChunkBytes);
    });

    it('a 5 MiB keyframe followed by an audio chunk does not disconnect a normally draining viewer', () => {
      const { host, guest, advance } = setup(real.media, real.backpressure);
      host.receive(videoChunk(1, true, 5 * 1024 * 1024));
      advance(50);
      host.receive(audioChunk(2));
      expect(guest.closeInfo).toBeNull();
      expect(videoSeqs(guest)).toEqual([]);
      expect(guest.messages(MessageType.AudioChunk).map((m) => m.seq)).toEqual([2]);
      expect(new TextDecoder().decode(host.messages(MessageType.Error)[0]!.payload)).toContain('media_too_large');
      // A keyframe at the cap is still relayed.
      host.receive(videoChunk(3, true, real.media.maxVideoChunkBytes));
      expect(videoSeqs(guest)).toEqual([3]);
      expect(guest.closeInfo).toBeNull();
    });

    it('an always-keyframe host cannot push a viewer that never drains past the hard limit', () => {
      const { host, guest, advance } = setup(real.media, real.backpressure);
      const size = real.media.maxVideoChunkBytes;
      for (let seq = 1; seq <= 40; seq++) {
        const before = guest.sent.length;
        host.receive(videoChunk(seq, true, size));
        if (guest.sent.length > before) guest.bufferedAmount += guest.sent.at(-1)!.byteLength;
        advance(600); // inside the sustained byte rate, so only backpressure is being exercised
      }
      expect(guest.closeInfo).toBeNull();
      expect(guest.bufferedAmount).toBeLessThanOrEqual(real.backpressure.hardLimitBytes);
      expect(guest.bufferedAmount).toBeGreaterThan(0);
    });
  });
});
