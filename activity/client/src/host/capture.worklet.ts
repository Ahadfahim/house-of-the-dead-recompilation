/**
 * AudioWorklet that collects the game's audio into fixed 20 ms stereo blocks and posts them
 * to the main thread, where an AudioEncoder (Opus) turns them into packets.
 * Runs in AudioWorkletGlobalScope: no DOM, no imports.
 */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, ctor: new (options: never) => AudioWorkletProcessor): void;

interface CaptureOptions {
  processorOptions?: { blockFrames?: number };
}

class PcmCapture extends AudioWorkletProcessor {
  private readonly block: number;
  private left: Float32Array;
  private right: Float32Array;
  private fill = 0;

  constructor(options: CaptureOptions) {
    super();
    this.block = Math.max(128, options.processorOptions?.blockFrames ?? 960);
    this.left = new Float32Array(this.block);
    this.right = new Float32Array(this.block);
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const ch0 = input?.[0];
    const ch1 = input?.[1] ?? ch0;
    // With nothing connected the quantum is empty: still advance the clock with silence so the
    // encoded stream stays continuous.
    const frames = ch0?.length ?? 128;
    for (let i = 0; i < frames; i++) {
      this.left[this.fill] = ch0 !== undefined ? (ch0[i] ?? 0) : 0;
      this.right[this.fill] = ch1 !== undefined ? (ch1[i] ?? 0) : 0;
      this.fill++;
      if (this.fill === this.block) {
        this.port.postMessage({ left: this.left, right: this.right }, [this.left.buffer, this.right.buffer]);
        this.left = new Float32Array(this.block);
        this.right = new Float32Array(this.block);
        this.fill = 0;
      }
    }
    return true;
  }
}

registerProcessor('hod1-pcm-capture', PcmCapture);

export {};
