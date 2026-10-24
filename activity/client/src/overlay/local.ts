import { AIM_MAX, type PlayerInput } from '@hod1/shared';
import { containRect, elementContentBox } from '../input/aim';
import type { OverlayPainter } from '../runtime/types';
import { SLOT_COLORS, drawCrosshair } from './crosshair';

/**
 * Guest-side crosshair drawn locally, on top of the decoded video, straight from the player's
 * own pointer. A real light-gun game shows no cursor and the video arrives one round trip
 * late, so without this the player would aim blind. Positioned with the same letterbox
 * geometry as input mapping, so what the player sees under the crosshair is what they aim at.
 */
export class LocalCrosshair {
  readonly canvas = document.createElement('canvas');
  private readonly ctx = this.canvas.getContext('2d');
  private slot: 1 | 2 | null = null;
  private last: PlayerInput | null = null;
  private resize: ResizeObserver | null = null;

  constructor(
    private readonly getGameCanvas: () => HTMLCanvasElement | null,
    private readonly getGameSize: () => { width: number; height: number } | null,
  ) {
    this.canvas.className = 'local-crosshair';
    this.canvas.setAttribute('aria-hidden', 'true');
  }

  /** Call once the canvas is in the DOM so it tracks its container size. */
  observe(): void {
    if (this.resize !== null || typeof ResizeObserver === 'undefined') return;
    this.resize = new ResizeObserver(() => this.redraw());
    this.resize.observe(this.canvas);
  }

  setSlot(slot: 1 | 2 | null): void {
    this.slot = slot;
    if (slot === null) this.last = null;
    this.redraw();
  }

  update(input: PlayerInput): void {
    this.last = { ...input };
    this.redraw();
  }

  dispose(): void {
    this.resize?.disconnect();
    this.resize = null;
  }

  readonly redraw = (): void => {
    const ctx = this.ctx;
    if (ctx === null) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const input = this.last;
    const slot = this.slot;
    const gameCanvas = this.getGameCanvas();
    const size = this.getGameSize();
    if (input === null || slot === null || gameCanvas === null || size === null) return;
    const picture = containRect(elementContentBox(gameCanvas), size.width, size.height);
    if (picture.width <= 0 || picture.height <= 0) return;
    const x = picture.left - rect.left + (input.aimX / AIM_MAX) * picture.width;
    const y = picture.top - rect.top + (input.aimY / AIM_MAX) * picture.height;
    drawCrosshair(ctx, {
      x,
      y,
      color: SLOT_COLORS[slot],
      size: Math.max(10, Math.round(Math.min(picture.width, picture.height) * 0.03)),
      trigger: input.trigger,
      reload: input.reload,
    });
  };
}

/**
 * Fallback for runtimes without setOverlay(): copies the runtime canvas into its own 2D canvas
 * each animation frame and paints the overlay on top. The Activity then displays and streams
 * this canvas instead of the runtime's.
 *
 * A WebGL runtime must keep its drawing buffer readable (preserveDrawingBuffer) or implement
 * setOverlay itself, otherwise drawImage may see a cleared canvas.
 */
export class CompositeSurface {
  readonly canvas = document.createElement('canvas');
  private readonly ctx = this.canvas.getContext('2d', { alpha: false });
  private raf = 0;

  constructor(
    private readonly source: HTMLCanvasElement,
    private readonly painter: OverlayPainter,
  ) {
    this.canvas.width = source.width;
    this.canvas.height = source.height;
  }

  start(): void {
    if (this.raf !== 0) return;
    const loop = (): void => {
      this.draw();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.raf !== 0) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** Draw one composite frame immediately (also used right before a capture). */
  draw(): void {
    const ctx = this.ctx;
    if (ctx === null) return;
    if (this.canvas.width !== this.source.width || this.canvas.height !== this.source.height) {
      this.canvas.width = this.source.width;
      this.canvas.height = this.source.height;
    }
    ctx.drawImage(this.source, 0, 0);
    this.painter(ctx, this.canvas.width, this.canvas.height);
  }
}
