import {
  FLAG_KEYFRAME,
  MessageType,
  encodeJsonMessage,
  encodeMessage,
  type AudioConfigPayload,
  type VideoConfigPayload,
} from '@hod1/shared';
import captureWorkletUrl from './capture.worklet.ts?worker&url';

export type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void;

export interface HostStreamerOptions {
  /** Canvas to capture (the runtime canvas, or the composite surface with crosshairs). */
  canvas: HTMLCanvasElement;
  audioContext: AudioContext;
  /** Game audio output, or null. */
  audioNode: AudioNode | null;
  /** Send one binary frame to the room server; false if the socket is not open. */
  send: (frame: Uint8Array) => boolean;
  bufferedAmount: () => number;
  log: LogFn;
  /** Runs right before each capture, e.g. to refresh a composite surface without relying on rAF. */
  beforeCapture?: () => void;
  frameRate?: number;
  videoBitrate?: number;
  keyframeIntervalMs?: number;
}

export interface HostStats {
  codec: string;
  encodedFps: number;
  encodeQueue: number;
  skipped: number;
  kbps: number;
  audio: boolean;
}

/** Skip capturing when the WebSocket send buffer is this far behind. */
const SOCKET_BACKLOG_LIMIT = 512 * 1024;
const MAX_ENCODE_QUEUE = 4;
const MIN_FORCED_KEYFRAME_GAP_MS = 250;
const modulesAdded = new WeakSet<BaseAudioContext>();

/** Even dimensions, as H.264 requires. */
function evenDown(n: number): number {
  return Math.max(2, n & ~1);
}

/**
 * Host side of the stream: samples the runtime canvas at a fixed rate into a WebCodecs
 * VideoEncoder (H.264 baseline, else VP8) and routes game audio through an AudioWorklet into
 * an Opus AudioEncoder. Chunks go out as binary protocol messages.
 */
export class HostStreamer {
  private readonly frameRate: number;
  private readonly interval: number;
  private readonly keyframeIntervalMs: number;
  private videoEncoder: VideoEncoder | null = null;
  private audioEncoder: AudioEncoder | null = null;
  private videoConfig: VideoEncoderConfig | null = null;
  private videoSeq = 0;
  private audioSeq = 0;
  private audioFrames = 0;
  private startedAt = 0;
  private nextAt = 0;
  private lastKeyAt = Number.NEGATIVE_INFINITY;
  private lastForcedAt = Number.NEGATIVE_INFINITY;
  private forceKey = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private captureNode: AudioWorkletNode | null = null;
  private silentSink: GainNode | null = null;
  private monitorConnected = false;
  private skipped = 0;
  private statWindow = { at: 0, frames: 0, bytes: 0, fps: 0, kbps: 0 };
  private codec = '';
  private videoPayload: VideoConfigPayload | null = null;
  private audioPayload: AudioConfigPayload | null = null;

  constructor(private readonly opts: HostStreamerOptions) {
    this.frameRate = opts.frameRate ?? 30;
    this.interval = 1000 / this.frameRate;
    this.keyframeIntervalMs = opts.keyframeIntervalMs ?? 2000;
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
      throw new Error('This browser has no WebCodecs VideoEncoder; it cannot host the stream.');
    }
    await this.configureVideo();
    await this.startAudio();
    this.running = true;
    this.forceKey = true;
    this.startedAt = performance.now();
    this.nextAt = this.startedAt;
    this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const enc of [this.videoEncoder, this.audioEncoder]) {
      try {
        if (enc !== null && enc.state !== 'closed') enc.close();
      } catch {
        // Already closed.
      }
    }
    this.videoEncoder = null;
    this.audioEncoder = null;
    if (this.captureNode !== null) {
      this.captureNode.port.onmessage = null;
      this.captureNode.disconnect();
      this.captureNode = null;
    }
    this.silentSink?.disconnect();
    this.silentSink = null;
    if (this.monitorConnected && this.opts.audioNode !== null) {
      try {
        this.opts.audioNode.disconnect(this.opts.audioContext.destination);
      } catch {
        // Not connected.
      }
    }
    this.monitorConnected = false;
  }

  /** Make the next captured frame a keyframe (guest joined, guest decode error, or a congestion drop). */
  requestKeyframe(): void {
    const now = performance.now();
    if (now - this.lastForcedAt < MIN_FORCED_KEYFRAME_GAP_MS) return;
    this.lastForcedAt = now;
    this.forceKey = true;
  }

  /**
   * Re-announce the stream after the socket reconnected: the server forgot its cached configs
   * (late joiners need them) and every viewer needs a fresh keyframe.
   */
  announce(): void {
    if (this.videoPayload !== null) {
      this.opts.send(encodeJsonMessage(MessageType.VideoConfig, this.videoPayload, { seq: 1, timestamp: 0 }));
    }
    if (this.audioPayload !== null) {
      this.opts.send(encodeJsonMessage(MessageType.AudioConfig, this.audioPayload, { seq: 1, timestamp: 0 }));
    }
    this.forceKey = true;
  }

  stats(): HostStats {
    return {
      codec: this.codec,
      encodedFps: this.statWindow.fps,
      encodeQueue: this.videoEncoder?.encodeQueueSize ?? 0,
      skipped: this.skipped,
      kbps: this.statWindow.kbps,
      audio: this.audioEncoder !== null,
    };
  }

  // ---- video ---------------------------------------------------------------------------

  private async pickVideoConfig(width: number, height: number): Promise<VideoEncoderConfig> {
    const base = {
      width,
      height,
      bitrate: this.opts.videoBitrate ?? 2_000_000,
      framerate: this.frameRate,
      latencyMode: 'realtime' as const,
      bitrateMode: 'constant' as const,
    };
    // Baseline profile; level 3.1 covers up to 1280x720, level 4.0 up to 1080p.
    const avcCodec = width * height > 1280 * 720 ? 'avc1.420028' : 'avc1.42001f';
    const candidates: VideoEncoderConfig[] = [
      { ...base, codec: avcCodec, avc: { format: 'annexb' } },
      { ...base, codec: 'vp8' },
    ];
    for (const candidate of candidates) {
      try {
        const support = await VideoEncoder.isConfigSupported(candidate);
        if (support.supported === true) return { ...candidate, ...(support.config ?? {}) };
      } catch {
        // Try the next codec.
      }
    }
    throw new Error('No supported video encoder (tried H.264 baseline and VP8).');
  }

  private async configureVideo(): Promise<void> {
    const canvas = this.opts.canvas;
    const width = evenDown(canvas.width);
    const height = evenDown(canvas.height);
    const config = await this.pickVideoConfig(width, height);
    this.videoConfig = config;
    this.codec = config.codec;
    const encoder = new VideoEncoder({
      output: (chunk) => this.onVideoChunk(chunk),
      error: (error) => this.onVideoError(error),
    });
    encoder.configure(config);
    this.videoEncoder = encoder;
    const payload: VideoConfigPayload = { codec: config.codec, width, height, frameRate: this.frameRate };
    this.videoPayload = payload;
    this.opts.send(encodeJsonMessage(MessageType.VideoConfig, payload, { seq: 1, timestamp: 0 }));
    this.opts.log('info', `video encoder ${config.codec} ${width}x${height} @${this.frameRate}fps`);
  }

  private onVideoError(error: DOMException): void {
    this.opts.log('error', `video encoder error: ${error.message}; restarting encoder`);
    if (!this.running) return;
    try {
      this.videoEncoder?.close();
    } catch {
      // Already closed.
    }
    this.videoEncoder = null;
    void this.configureVideo().then(
      () => {
        this.forceKey = true;
      },
      (e: unknown) => this.opts.log('error', `cannot restart video encoder: ${(e as Error).message}`),
    );
  }

  private onVideoChunk(chunk: EncodedVideoChunk): void {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.statWindow.frames++;
    this.statWindow.bytes += data.byteLength;
    this.opts.send(
      encodeMessage({
        type: MessageType.VideoChunk,
        flags: chunk.type === 'key' ? FLAG_KEYFRAME : 0,
        seq: ++this.videoSeq,
        timestamp: Math.round(chunk.timestamp / 1000),
        payload: data,
      }),
    );
  }

  private readonly tick = (): void => {
    if (!this.running) return;
    const now = performance.now();
    this.captureFrame(now);
    this.updateStats(now);
    this.nextAt += this.interval;
    if (now > this.nextAt + this.interval * 3) this.nextAt = now + this.interval; // do not burst to catch up
    this.timer = setTimeout(this.tick, Math.max(0, this.nextAt - performance.now()));
  };

  private captureFrame(now: number): void {
    const encoder = this.videoEncoder;
    if (encoder === null || encoder.state !== 'configured') return;
    const backlog = this.opts.bufferedAmount();
    if (encoder.encodeQueueSize > MAX_ENCODE_QUEUE || backlog > SOCKET_BACKLOG_LIMIT) {
      this.skipped++;
      // Dropping a captured frame breaks the delta chain for everybody: resync with a keyframe.
      this.forceKey = true;
      return;
    }
    const key = this.forceKey || now - this.lastKeyAt >= this.keyframeIntervalMs;
    let frame: VideoFrame;
    try {
      this.opts.beforeCapture?.();
      frame = new VideoFrame(this.opts.canvas, { timestamp: Math.round((now - this.startedAt) * 1000) });
    } catch (error) {
      this.opts.log('warn', `cannot capture canvas: ${(error as Error).message}`);
      return;
    }
    try {
      encoder.encode(frame, { keyFrame: key });
    } finally {
      frame.close();
    }
    if (key) {
      this.lastKeyAt = now;
      this.forceKey = false;
    }
  }

  private updateStats(now: number): void {
    const w = this.statWindow;
    if (w.at === 0) w.at = now;
    const elapsed = now - w.at;
    if (elapsed >= 1000) {
      w.fps = Math.round((w.frames * 1000) / elapsed);
      w.kbps = Math.round((w.bytes * 8) / elapsed);
      w.at = now;
      w.frames = 0;
      w.bytes = 0;
    }
  }

  // ---- audio ---------------------------------------------------------------------------

  private async startAudio(): Promise<void> {
    const { audioNode, audioContext: ctx } = this.opts;
    if (audioNode === null) {
      this.opts.log('info', 'runtime has no audio output; streaming video only');
      return;
    }
    // The host always hears its own game.
    audioNode.connect(ctx.destination);
    this.monitorConnected = true;

    if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
      this.opts.log('warn', 'no WebCodecs AudioEncoder in this browser: guests will get no audio');
      return;
    }
    const config: AudioEncoderConfig = {
      codec: 'opus',
      sampleRate: ctx.sampleRate,
      numberOfChannels: 2,
      bitrate: 96_000,
    };
    try {
      const support = await AudioEncoder.isConfigSupported(config);
      if (support.supported !== true) throw new Error(`opus at ${ctx.sampleRate} Hz is not supported`);
      if (!modulesAdded.has(ctx)) {
        await ctx.audioWorklet.addModule(captureWorkletUrl);
        modulesAdded.add(ctx);
      }
    } catch (error) {
      this.opts.log('warn', `audio streaming disabled: ${(error as Error).message}`);
      return;
    }

    const encoder = new AudioEncoder({
      output: (chunk) => this.onAudioChunk(chunk),
      error: (error) => this.opts.log('error', `audio encoder error: ${error.message}`),
    });
    encoder.configure(config);
    this.audioEncoder = encoder;
    this.audioFrames = 0;

    const node = new AudioWorkletNode(ctx, 'hod1-pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      processorOptions: { blockFrames: Math.round(ctx.sampleRate * 0.02) },
    });
    node.port.onmessage = (event: MessageEvent<{ left: Float32Array; right: Float32Array }>) => {
      this.encodeAudioBlock(event.data.left, event.data.right);
    };
    // A worklet only runs while it is connected towards the destination; keep it silent.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    node.connect(sink);
    sink.connect(ctx.destination);
    audioNode.connect(node);
    this.captureNode = node;
    this.silentSink = sink;

    const payload: AudioConfigPayload = { codec: 'opus', sampleRate: ctx.sampleRate, channels: 2 };
    this.audioPayload = payload;
    this.opts.send(encodeJsonMessage(MessageType.AudioConfig, payload, { seq: 1, timestamp: 0 }));
    this.opts.log('info', `audio encoder opus ${ctx.sampleRate} Hz stereo`);
  }

  private encodeAudioBlock(left: Float32Array, right: Float32Array): void {
    const encoder = this.audioEncoder;
    if (encoder === null || encoder.state !== 'configured') return;
    const frames = left.length;
    const planar = new Float32Array(frames * 2);
    planar.set(left, 0);
    planar.set(right, frames);
    const data = new AudioData({
      format: 'f32-planar',
      sampleRate: this.opts.audioContext.sampleRate,
      numberOfFrames: frames,
      numberOfChannels: 2,
      timestamp: Math.round((this.audioFrames * 1_000_000) / this.opts.audioContext.sampleRate),
      data: planar,
    });
    this.audioFrames += frames;
    try {
      encoder.encode(data);
    } finally {
      data.close();
    }
  }

  private onAudioChunk(chunk: EncodedAudioChunk): void {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.opts.send(
      encodeMessage({
        type: MessageType.AudioChunk,
        seq: ++this.audioSeq,
        timestamp: Math.round(chunk.timestamp / 1000),
        payload: data,
      }),
    );
  }
}
