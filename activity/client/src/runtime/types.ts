import type { PlayerInput } from '@hod1/shared';

export type { PlayerInput };

/**
 * What the user handed to the Activity. The real game adapter loads the user's local game
 * folder, either through the File System Access API (a directory handle) or through a
 * `<input type=file webkitdirectory>` fallback (a FileList whose files carry webkitRelativePath).
 * Nothing here is ever uploaded: the runtime reads it in this browser only.
 */
export type RuntimeSource = FileSystemDirectoryHandle | FileList;

export interface RuntimeContext {
  /**
   * AudioContext created by the Activity inside a user gesture. The runtime builds its audio
   * graph on it and exposes the result through getAudioNode().
   */
  audioContext: AudioContext;
}

export interface RuntimeInfo {
  id: string;
  /** Human readable name. Fixtures must say so, e.g. "TEST FIXTURE - not the game". */
  label: string;
  isFixture: boolean;
  /** Logical picture size in pixels. The canvas backing store matches it. */
  width: number;
  height: number;
  frameRate: number;
}

/**
 * Paints on top of the finished game frame. `width`/`height` are the canvas backing size.
 * Coordinates for per-slot aim are the fixed-point aim scaled to that size.
 */
export type OverlayPainter = (ctx: CanvasRenderingContext2D, width: number, height: number) => void;

/**
 * Boundary between the Activity shell and a game runtime. The adapter owns loading local game
 * data, advancing the game, producing video and audio, and releasing its resources. It must not
 * import or call Discord APIs.
 */
export interface RuntimeAdapter {
  /** Valid after load() resolves. */
  readonly info: RuntimeInfo;
  load(source: RuntimeSource, context: RuntimeContext): Promise<RuntimeInfo>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Release every resource (audio nodes, workers, buffers, file handles). Idempotent. */
  dispose(): void;
  /** Canvas that always holds the latest presented frame. */
  getCanvas(): HTMLCanvasElement;
  /** Game audio output, or null when the runtime has none. */
  getAudioNode(): AudioNode | null;
  /** Latest logical input of a player slot (1 or 2). */
  setInput(slot: 1 | 2, input: PlayerInput): void;
  /**
   * Optional overlay hook. When implemented, the runtime calls the painter after it has drawn
   * each frame into its 2D canvas, so the host can burn per-slot crosshairs into the picture it
   * streams. A real light-gun game shows no cursor, so without this nobody would see where the
   * other player aims. Runtimes that cannot expose a 2D context (for example WebGL) omit it and
   * the Activity composites the overlay on a separate canvas instead.
   */
  setOverlay?(painter: OverlayPainter | null): void;
}

/** Thrown by the registry while no real game adapter has been registered. */
export class RuntimeUnavailableError extends Error {
  readonly code = 'runtimeUnavailable';
  constructor(message = 'runtimeUnavailable: the original game runtime adapter has not been built yet') {
    super(message);
    this.name = 'RuntimeUnavailableError';
  }
}
