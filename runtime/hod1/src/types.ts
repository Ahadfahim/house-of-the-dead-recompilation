// Structural mirror of the Discord Activity's runtime boundary:
// activity/client/src/runtime/types.ts and activity/shared/src/input.ts on
// branch claude/hod1-activity (9a3cf07). The adapter compiles on its own, so
// it restates the types instead of importing across workspaces; TypeScript's
// structural typing makes a Hod1Runtime assignable to the Activity's
// RuntimeAdapter as long as the two stay identical. Keep them in sync.

/** Aim is a 16-bit fixed-point fraction of the game viewport: 0 = left/top, 65535 = right/bottom. */
export const AIM_MAX = 0xffff;

export interface PlayerInput {
  aimX: number;
  aimY: number;
  trigger: boolean;
  reload: boolean;
  start: boolean;
}

/**
 * What the user handed to the Activity: a directory handle (File System Access API) or the
 * FileList of an `<input type=file webkitdirectory>` (files carry webkitRelativePath).
 */
export type RuntimeSource = FileSystemDirectoryHandle | FileList;

export interface RuntimeContext {
  /** AudioContext created by the Activity inside a user gesture. */
  audioContext: AudioContext;
}

export interface RuntimeInfo {
  id: string;
  label: string;
  isFixture: boolean;
  width: number;
  height: number;
  frameRate: number;
}

export type OverlayPainter = (ctx: CanvasRenderingContext2D, width: number, height: number) => void;

export interface RuntimeAdapter {
  readonly info: RuntimeInfo;
  load(source: RuntimeSource, context: RuntimeContext): Promise<RuntimeInfo>;
  start(): Promise<void>;
  stop(): Promise<void>;
  dispose(): void;
  getCanvas(): HTMLCanvasElement;
  getAudioNode(): AudioNode | null;
  setInput(slot: 1 | 2, input: PlayerInput): void;
  setOverlay?(painter: OverlayPainter | null): void;
}
