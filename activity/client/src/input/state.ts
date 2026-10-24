import { AIM_MAX, NEUTRAL_INPUT, buttonEdges, type PlayerInput } from '@hod1/shared';

export type ButtonName = 'trigger' | 'reload' | 'start';

export interface EmittedInput {
  state: PlayerInput;
  /** Bitmask (BUTTON_*) of buttons that changed since the previous emitted input. */
  edges: number;
  /** True when only the aim moved. */
  aimOnly: boolean;
}

/**
 * DOM-free input state machine. Tracks aim plus trigger/reload/start and produces
 * "edge" records: each emission carries the full state and which buttons flipped.
 */
export class InputState {
  private current: PlayerInput = { ...NEUTRAL_INPUT };
  private lastEmitted: PlayerInput = { ...NEUTRAL_INPUT };
  private aimDirty = false;

  setAim(aimX: number, aimY: number): void {
    const x = Math.min(AIM_MAX, Math.max(0, Math.round(aimX)));
    const y = Math.min(AIM_MAX, Math.max(0, Math.round(aimY)));
    if (x !== this.current.aimX || y !== this.current.aimY) {
      this.current.aimX = x;
      this.current.aimY = y;
      this.aimDirty = true;
    }
  }

  setButton(name: ButtonName, down: boolean): void {
    this.current[name] = down;
  }

  releaseAll(): void {
    this.current.trigger = false;
    this.current.reload = false;
    this.current.start = false;
  }

  snapshot(): PlayerInput {
    return { ...this.current };
  }

  /** Returns a record if anything changed since the last emission, else null. */
  take(): EmittedInput | null {
    const edges = buttonEdges(this.lastEmitted, this.current);
    if (edges === 0 && !this.aimDirty) return null;
    const state = this.snapshot();
    this.lastEmitted = state;
    this.aimDirty = false;
    return { state: { ...state }, edges, aimOnly: edges === 0 };
  }
}
