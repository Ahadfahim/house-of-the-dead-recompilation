/**
 * AudioWorklet ring-buffer player for decoded Opus audio.
 *
 * The main thread posts decoded stereo blocks; this processor plays them with a small jitter
 * buffer. It starts only after `targetFrames` are queued, goes silent and re-primes on underrun,
 * and trims the oldest audio when latency grows past `maxFrames`, so delay stays bounded.
 * Runs in AudioWorkletGlobalScope: no DOM, no imports.
 */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, ctor: new (options: never) => AudioWorkletProcessor): void;

interface PlaybackOptions {
  processorOptions?: { capacityFrames?: number; targetFrames?: number; maxFrames?: number };
}

class PcmPlayback extends AudioWorkletProcessor {
  private readonly capacity: number;
  private readonly target: number;
  private readonly max: number;
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readIndex = 0;
  private writeIndex = 0;
  private buffered = 0;
  private primed = false;
  private underruns = 0;
  private trimmed = 0;
  private quanta = 0;

  constructor(options: PlaybackOptions) {
    super();
    const o = options.processorOptions ?? {};
    this.capacity = Math.max(4096, o.capacityFrames ?? 48000);
    this.target = Math.min(this.capacity / 2, o.targetFrames ?? 2880);
    this.max = Math.min(this.capacity - 1, o.maxFrames ?? 9600);
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.port.onmessage = (event: MessageEvent<{ left: Float32Array; right: Float32Array }>) => {
      this.push(event.data.left, event.data.right);
    };
  }

  private drop(frames: number): void {
    const n = Math.min(frames, this.buffered);
    this.readIndex = (this.readIndex + n) % this.capacity;
    this.buffered -= n;
    this.trimmed += n;
  }

  private push(left: Float32Array, right: Float32Array): void {
    const n = Math.min(left.length, right.length);
    for (let i = 0; i < n; i++) {
      if (this.buffered === this.capacity) this.drop(1);
      this.left[this.writeIndex] = left[i] ?? 0;
      this.right[this.writeIndex] = right[i] ?? 0;
      this.writeIndex = (this.writeIndex + 1) % this.capacity;
      this.buffered++;
    }
    if (this.buffered > this.max) this.drop(this.buffered - this.target);
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const outL = out?.[0];
    const outR = out?.[1] ?? outL;
    if (outL === undefined || outR === undefined) return true;
    const n = outL.length;
    if (!this.primed && this.buffered >= this.target) this.primed = true;
    if (this.primed && this.buffered < n) {
      this.primed = false;
      this.underruns++;
    }
    if (this.primed) {
      for (let i = 0; i < n; i++) {
        outL[i] = this.left[this.readIndex] ?? 0;
        outR[i] = this.right[this.readIndex] ?? 0;
        this.readIndex = (this.readIndex + 1) % this.capacity;
      }
      this.buffered -= n;
    } else {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
    }
    if (++this.quanta % 32 === 0) {
      this.port.postMessage({ buffered: this.buffered, underruns: this.underruns, trimmed: this.trimmed });
    }
    return true;
  }
}

registerProcessor('hod1-pcm-playback', PcmPlayback);

export {};
