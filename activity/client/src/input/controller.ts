import { elementContentBox, pointerToAim } from './aim';
import { InputState, type EmittedInput } from './state';

export interface InputControllerOptions {
  /** Element that receives pointer and keyboard events (the letterboxed viewport). */
  target: HTMLElement;
  /** The element whose content box is the letterboxed picture (the game canvas). */
  getCanvas: () => HTMLCanvasElement | null;
  /** Logical size of the game picture used for letterbox math. */
  getGameSize: () => { width: number; height: number } | null;
  /** Called for each input change; aim-only updates are coalesced to one per animation frame. */
  onInput: (input: EmittedInput) => void;
  /** Return false to ignore input (spectators, or before the game is visible). */
  isEnabled: () => boolean;
}

const INTERACTIVE = 'button, input, select, textarea, a, [contenteditable]';

/**
 * Pointer and keyboard to logical light-gun input.
 * Left button = trigger, right button = reload, Enter/Space = start.
 */
export class InputController {
  private readonly state = new InputState();
  private raf = 0;
  private attached = false;
  private readonly cleanup: Array<() => void> = [];

  constructor(private readonly opts: InputControllerOptions) {}

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const t = this.opts.target;
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      handler: (e: HTMLElementEventMap[K]) => void,
    ): void => {
      el.addEventListener(type, handler);
      this.cleanup.push(() => el.removeEventListener(type, handler));
    };

    on(t, 'pointermove', (e) => {
      if (!this.opts.isEnabled()) return;
      this.updateAim(e);
      this.scheduleFlush();
    });
    on(t, 'pointerdown', (e) => {
      if (!this.opts.isEnabled()) return;
      t.focus({ preventScroll: true });
      try {
        t.setPointerCapture(e.pointerId);
      } catch {
        // Pointer capture is a convenience (keeps the release even when leaving the window).
      }
      this.updateAim(e);
      if (e.button === 0) this.state.setButton('trigger', true);
      else if (e.button === 2) this.state.setButton('reload', true);
      else return;
      e.preventDefault();
      this.flushNow();
    });
    const release = (e: PointerEvent): void => {
      if (e.button === 0) this.state.setButton('trigger', false);
      else if (e.button === 2) this.state.setButton('reload', false);
      else return;
      if (this.opts.isEnabled()) this.updateAim(e);
      this.flushNow();
    };
    on(t, 'pointerup', release);
    on(t, 'pointercancel', () => {
      this.state.releaseAll();
      this.flushNow();
    });
    on(t, 'contextmenu', (e) => e.preventDefault());

    const keyHandler = (down: boolean) => (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ' && e.code !== 'Space') return;
      if (e.target instanceof Element && e.target.closest(INTERACTIVE)) return;
      if (!this.opts.isEnabled()) return;
      e.preventDefault();
      if (down && e.repeat) return;
      this.state.setButton('start', down);
      this.flushNow();
    };
    const keydown = keyHandler(true);
    const keyup = keyHandler(false);
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    this.cleanup.push(() => window.removeEventListener('keydown', keydown));
    this.cleanup.push(() => window.removeEventListener('keyup', keyup));

    // Never leave a button stuck down when focus is lost.
    const releaseAll = (): void => {
      this.state.releaseAll();
      this.flushNow();
    };
    window.addEventListener('blur', releaseAll);
    this.cleanup.push(() => window.removeEventListener('blur', releaseAll));
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') releaseAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    this.cleanup.push(() => document.removeEventListener('visibilitychange', onVisibility));
  }

  detach(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    if (this.raf !== 0) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.attached = false;
  }

  /** Release everything and report the release (used when role changes or the game stops). */
  reset(): void {
    this.state.releaseAll();
    this.flushNow();
  }

  private updateAim(e: PointerEvent): void {
    const canvas = this.opts.getCanvas();
    const size = this.opts.getGameSize();
    if (canvas === null || size === null) return;
    const aim = pointerToAim(e.clientX, e.clientY, elementContentBox(canvas), size.width, size.height);
    this.state.setAim(aim.aimX, aim.aimY);
  }

  private scheduleFlush(): void {
    if (this.raf !== 0) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.flush();
    });
  }

  private flushNow(): void {
    if (this.raf !== 0) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.flush();
  }

  private flush(): void {
    const out = this.state.take();
    if (out !== null) this.opts.onInput(out);
  }
}
