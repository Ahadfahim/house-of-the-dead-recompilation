import {
  isKeyframe,
  type AudioConfigPayload,
  type Message,
  type VideoConfigPayload,
} from '@hod1/shared';
import type { LogFn } from '../host/streamer';
import playbackWorkletUrl from './playback.worklet.ts?worker&url';

export interface GuestViewerOptions {
  audioContext: AudioContext;
  /** Ask the host (through the server) for a keyframe. */
  requestKeyframe: () => void;
  log: LogFn;
  /** Fired when the first decoded frame of a stream is drawn. */
  onFirstFrame?: () => void;
  /** Fired when the stream picture size is known or changes. */
  onSize?: (width: number, height: number) => void;
}

export interface ViewerStats {
  codec: string;
  fps: number;
  decodeQueue: number;
  droppedVideo: number;
  keyframesWaiting: boolean;
  audioBufferedMs: number;
  audioUnderruns: number;
}

const KEYFRAME_RETRY_MS = 1000;
const MAX_DECODE_QUEUE = 10;
const modulesAdded = new WeakSet<BaseAudioContext>();

/**
 * Guest/spectator side: WebCodecs VideoDecoder drawing the newest frame onto a canvas, and an
 * AudioDecoder feeding an AudioWorklet ring buffer. Delta frames are dropped until a keyframe
 * (after a join, a gap, a decoder error or an overloaded decoder) and one is requested.
 */
export class GuestViewer {
  readonly canvas = document.createElement('canvas');
  private readonly draw2d = this.canvas.getContext('2d', { alpha: false });
  private videoDecoder: VideoDecoder | null = null;
  private videoConfig: VideoConfigPayload | null = null;
  private needKeyframe = true;
  private lastVideoSeq: number | null = null;
  private lastKeyRequestAt = Number.NEGATIVE_INFINITY;
  private pending: VideoFrame | null = null;
  private raf = 0;
  private sawFirstFrame = false;
  private droppedVideo = 0;
  private fpsWindow = { at: 0, frames: 0, fps: 0 };
  private configuring = 0;
  private unsupported = false;

  private audioDecoder: AudioDecoder | null = null;
  private audioConfig: AudioConfigPayload | null = null;
  private playback: AudioWorkletNode | null = null;
  private audioStats = { buffered: 0, underruns: 0 };
  private audioReady: Promise<void> | null = null;

  constructor(private readonly opts: GuestViewerOptions) {
    this.canvas.width = 640;
    this.canvas.height = 480;
    this.canvas.setAttribute('aria-label', 'Streamed game picture');
  }

  // ---- video ---------------------------------------------------------------------------

  async configureVideo(config: VideoConfigPayload): Promise<void> {
    const same =
      this.videoConfig !== null &&
      this.videoConfig.codec === config.codec &&
      this.videoConfig.width === config.width &&
      this.videoConfig.height === config.height;
    if (same && this.videoDecoder !== null && this.videoDecoder.state === 'configured') {
      // Host restarted its encoder or a new host started with identical settings: resync only.
      this.resync();
      return;
    }
    const ticket = ++this.configuring;
    this.closeVideoDecoder();
    if (typeof VideoDecoder === 'undefined') {
      this.unsupported = true;
      this.opts.log('error', 'This browser has no WebCodecs VideoDecoder; it cannot show the stream.');
      return;
    }
    const decoderConfig: VideoDecoderConfig = {
      codec: config.codec,
      codedWidth: config.width,
      codedHeight: config.height,
      optimizeForLatency: true,
    };
    let supported = false;
    try {
      supported = (await VideoDecoder.isConfigSupported(decoderConfig)).supported === true;
    } catch {
      supported = false;
    }
    if (ticket !== this.configuring) return; // a newer config superseded this one
    if (!supported) {
      this.unsupported = true;
      this.opts.log('error', `This browser cannot decode the host's video codec (${config.codec}).`);
      return;
    }
    this.unsupported = false;
    this.videoConfig = config;
    this.canvas.width = config.width;
    this.canvas.height = config.height;
    this.opts.onSize?.(config.width, config.height);
    const decoder = new VideoDecoder({
      output: (frame) => this.onFrame(frame),
      error: (error) => {
        this.opts.log('warn', `video decoder error: ${error.message}; resyncing`);
        void this.rebuildDecoder();
      },
    });
    decoder.configure(decoderConfig);
    this.videoDecoder = decoder;
    this.resync();
  }

  onVideoChunk(message: Message): void {
    const decoder = this.videoDecoder;
    if (decoder === null || decoder.state !== 'configured') return;
    const key = isKeyframe(message);
    const gap = this.lastVideoSeq !== null && ((this.lastVideoSeq + 1) >>> 0) !== message.seq;
    this.lastVideoSeq = message.seq;
    if (gap && !key && !this.needKeyframe) {
      this.needKeyframe = true;
      this.requestKeyframe();
    }
    if (this.needKeyframe && !key) {
      this.droppedVideo++;
      this.requestKeyframe();
      return;
    }
    if (decoder.decodeQueueSize > MAX_DECODE_QUEUE && !key) {
      // The decoder cannot keep up: drop until the next keyframe rather than fall behind.
      this.needKeyframe = true;
      this.droppedVideo++;
      this.requestKeyframe();
      return;
    }
    if (key) this.needKeyframe = false;
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: key ? 'key' : 'delta',
          timestamp: message.timestamp * 1000,
          data: message.payload,
        }),
      );
    } catch (error) {
      this.opts.log('warn', `decode failed: ${(error as Error).message}`);
      void this.rebuildDecoder();
    }
  }

  private resync(): void {
    this.needKeyframe = true;
    this.lastVideoSeq = null;
    this.sawFirstFrame = false;
    this.requestKeyframe(true);
  }

  private requestKeyframe(force = false): void {
    const now = performance.now();
    if (!force && now - this.lastKeyRequestAt < KEYFRAME_RETRY_MS) return;
    this.lastKeyRequestAt = now;
    this.opts.requestKeyframe();
  }

  private async rebuildDecoder(): Promise<void> {
    const config = this.videoConfig;
    if (config === null) return;
    this.videoConfig = null; // force a full reconfigure
    await this.configureVideo(config);
  }

  private closeVideoDecoder(): void {
    try {
      if (this.videoDecoder !== null && this.videoDecoder.state !== 'closed') this.videoDecoder.close();
    } catch {
      // Already closed.
    }
    this.videoDecoder = null;
    this.pending?.close();
    this.pending = null;
  }

  private onFrame(frame: VideoFrame): void {
    this.fpsWindow.frames++;
    // Latest frame wins: if the page could not paint the previous one, replace it.
    this.pending?.close();
    this.pending = frame;
    if (this.raf === 0) {
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.paint();
      });
    }
  }

  private paint(): void {
    const frame = this.pending;
    this.pending = null;
    if (frame === null) return;
    this.draw2d?.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    frame.close();
    if (!this.sawFirstFrame) {
      this.sawFirstFrame = true;
      this.opts.onFirstFrame?.();
    }
  }

  // ---- audio ---------------------------------------------------------------------------

  async configureAudio(config: AudioConfigPayload): Promise<void> {
    this.audioConfig = config;
    if (typeof AudioDecoder === 'undefined') {
      this.opts.log('warn', 'no WebCodecs AudioDecoder in this browser: stream will be silent');
      return;
    }
    this.closeAudioDecoder();
    const decoderConfig: AudioDecoderConfig = {
      codec: config.codec,
      sampleRate: config.sampleRate,
      numberOfChannels: config.channels,
    };
    try {
      if ((await AudioDecoder.isConfigSupported(decoderConfig)).supported !== true) {
        throw new Error('opus decoding is not supported');
      }
      await this.ensurePlayback();
    } catch (error) {
      this.opts.log('warn', `audio disabled: ${(error as Error).message}`);
      return;
    }
    if (this.audioConfig !== config) return; // superseded
    const ctx = this.opts.audioContext;
    if (ctx.sampleRate !== config.sampleRate) {
      this.opts.log('warn', `audio context runs at ${ctx.sampleRate} Hz but the stream is ${config.sampleRate} Hz`);
    }
    const decoder = new AudioDecoder({
      output: (data) => this.onAudioData(data),
      error: (error) => this.opts.log('warn', `audio decoder error: ${error.message}`),
    });
    decoder.configure(decoderConfig);
    this.audioDecoder = decoder;
  }

  onAudioChunk(message: Message): void {
    const decoder = this.audioDecoder;
    if (decoder === null || decoder.state !== 'configured') return;
    try {
      decoder.decode(
        new EncodedAudioChunk({ type: 'key', timestamp: message.timestamp * 1000, data: message.payload }),
      );
    } catch (error) {
      this.opts.log('warn', `audio decode failed: ${(error as Error).message}`);
    }
  }

  private ensurePlayback(): Promise<void> {
    if (this.audioReady !== null) return this.audioReady;
    const ctx = this.opts.audioContext;
    this.audioReady = (async () => {
      if (!modulesAdded.has(ctx)) {
        await ctx.audioWorklet.addModule(playbackWorkletUrl);
        modulesAdded.add(ctx);
      }
      const rate = ctx.sampleRate;
      const node = new AudioWorkletNode(ctx, 'hod1-pcm-playback', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          capacityFrames: rate,
          targetFrames: Math.round(rate * 0.06),
          maxFrames: Math.round(rate * 0.2),
        },
      });
      node.port.onmessage = (event: MessageEvent<{ buffered: number; underruns: number }>) => {
        this.audioStats = event.data;
      };
      node.connect(ctx.destination);
      this.playback = node;
    })();
    this.audioReady.catch(() => {
      this.audioReady = null;
    });
    return this.audioReady;
  }

  private onAudioData(data: AudioData): void {
    const frames = data.numberOfFrames;
    const left = new Float32Array(frames);
    const right = data.numberOfChannels > 1 ? new Float32Array(frames) : left;
    try {
      data.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
      if (right !== left) data.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
    } finally {
      data.close();
    }
    const port = this.playback?.port;
    if (port === undefined) return;
    // Mono streams are duplicated into both channels.
    const out = right === left ? left.slice() : right;
    port.postMessage({ left, right: out }, [left.buffer, out.buffer]);
  }

  private closeAudioDecoder(): void {
    try {
      if (this.audioDecoder !== null && this.audioDecoder.state !== 'closed') this.audioDecoder.close();
    } catch {
      // Already closed.
    }
    this.audioDecoder = null;
  }

  // ---- lifecycle -----------------------------------------------------------------------

  /** Drop all decode state (host changed, or this client became the host). */
  reset(): void {
    ++this.configuring;
    this.closeVideoDecoder();
    this.closeAudioDecoder();
    this.videoConfig = null;
    this.audioConfig = null;
    this.needKeyframe = true;
    this.lastVideoSeq = null;
    this.sawFirstFrame = false;
  }

  stats(): ViewerStats {
    const now = performance.now();
    const w = this.fpsWindow;
    if (w.at === 0) w.at = now;
    if (now - w.at >= 1000) {
      w.fps = Math.round((w.frames * 1000) / (now - w.at));
      w.frames = 0;
      w.at = now;
    }
    const rate = this.opts.audioContext.sampleRate;
    return {
      codec: this.videoConfig?.codec ?? (this.unsupported ? 'unsupported' : '-'),
      fps: w.fps,
      decodeQueue: this.videoDecoder?.decodeQueueSize ?? 0,
      droppedVideo: this.droppedVideo,
      keyframesWaiting: this.needKeyframe,
      audioBufferedMs: Math.round((this.audioStats.buffered * 1000) / rate),
      audioUnderruns: this.audioStats.underruns,
    };
  }

  dispose(): void {
    this.reset();
    if (this.raf !== 0) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.playback !== null) {
      this.playback.port.onmessage = null;
      this.playback.disconnect();
      this.playback = null;
    }
    this.audioReady = null;
    this.canvas.remove();
  }
}
