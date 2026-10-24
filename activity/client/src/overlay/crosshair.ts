import { AIM_MAX, NEUTRAL_INPUT, type PlayerInput } from '@hod1/shared';
import type { OverlayPainter } from '../runtime/types';

export const SLOT_COLORS: Record<1 | 2, string> = { 1: '#ff4d4d', 2: '#4dd2ff' };

export interface CrosshairStyle {
  x: number;
  y: number;
  color: string;
  /** Radius of the ring in pixels. */
  size: number;
  trigger: boolean;
  reload: boolean;
  label?: string;
  /** Thin, translucent variant used for the network "echo" of a locally drawn crosshair. */
  faint?: boolean;
}

/** Draw one light-gun crosshair. Shared by the host-baked overlay and the guest local overlay. */
export function drawCrosshair(ctx: CanvasRenderingContext2D, s: CrosshairStyle): void {
  const { x, y, size } = s;
  ctx.save();
  ctx.globalAlpha = s.faint === true ? 0.55 : 1;
  // Dark outline first so the crosshair reads on bright scenes.
  for (const pass of [0, 1]) {
    ctx.strokeStyle = pass === 0 ? 'rgba(0,0,0,0.8)' : s.color;
    ctx.lineWidth = (s.faint === true ? 1.5 : 2.5) + (pass === 0 ? 2 : 0);
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.moveTo(x - size * 1.5, y);
    ctx.lineTo(x - size * 0.4, y);
    ctx.moveTo(x + size * 0.4, y);
    ctx.lineTo(x + size * 1.5, y);
    ctx.moveTo(x, y - size * 1.5);
    ctx.lineTo(x, y - size * 0.4);
    ctx.moveTo(x, y + size * 0.4);
    ctx.lineTo(x, y + size * 1.5);
    ctx.stroke();
  }
  if (s.trigger) {
    ctx.fillStyle = s.color;
    ctx.beginPath();
    ctx.arc(x, y, size * 0.45, 0, Math.PI * 2);
    ctx.fill();
  }
  if (s.reload) {
    ctx.fillStyle = s.color;
    ctx.font = `bold ${Math.max(10, Math.round(size * 0.9))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('RELOAD', x, y - size * 1.9);
  }
  if (s.label !== undefined) {
    ctx.fillStyle = s.color;
    ctx.font = `bold ${Math.max(10, Math.round(size * 0.8))}px system-ui, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText(s.label, x + size * 1.2, y - size * 1.2);
  }
  ctx.restore();
}

/**
 * Host-side per-slot crosshair painter. Feed it each slot's latest input; hand `paint` to the
 * runtime's overlay hook (or to the compositor) so crosshairs end up in the streamed picture.
 */
export class SlotOverlay {
  private readonly inputs: Record<1 | 2, PlayerInput> = { 1: { ...NEUTRAL_INPUT }, 2: { ...NEUTRAL_INPUT } };
  private readonly active: Record<1 | 2, boolean> = { 1: false, 2: false };

  setActive(slot: 1 | 2, active: boolean): void {
    this.active[slot] = active;
  }

  isActive(slot: 1 | 2): boolean {
    return this.active[slot];
  }

  setInput(slot: 1 | 2, input: PlayerInput): void {
    this.inputs[slot] = { ...input };
  }

  /** Arrow function so it can be passed around as an OverlayPainter. */
  readonly paint: OverlayPainter = (ctx, width, height) => {
    const size = Math.max(10, Math.round(Math.min(width, height) * 0.03));
    for (const slot of [1, 2] as const) {
      if (!this.active[slot]) continue;
      const input = this.inputs[slot];
      drawCrosshair(ctx, {
        x: (input.aimX / AIM_MAX) * width,
        y: (input.aimY / AIM_MAX) * height,
        color: SLOT_COLORS[slot],
        size,
        trigger: input.trigger,
        reload: input.reload,
        label: `P${slot}`,
      });
    }
  };
}
