import { describe, expect, it } from 'vitest';
import { AIM_MAX, BUTTON_RELOAD, BUTTON_START, BUTTON_TRIGGER } from '@hod1/shared';
import { containRect, pointerToAim, type Box } from '../src/input/aim';
import { InputState } from '../src/input/state';

describe('letterbox geometry', () => {
  it('pillarboxes a 4:3 picture in a wide container and centres it', () => {
    const picture = containRect({ left: 10, top: 20, width: 1600, height: 600 }, 640, 480);
    expect(picture.height).toBeCloseTo(600);
    expect(picture.width).toBeCloseTo(800);
    expect(picture.left).toBeCloseTo(10 + 400);
    expect(picture.top).toBeCloseTo(20);
  });

  it('letterboxes a 4:3 picture in a tall container', () => {
    const picture = containRect({ left: 0, top: 0, width: 800, height: 900 }, 640, 480);
    expect(picture.width).toBeCloseTo(800);
    expect(picture.height).toBeCloseTo(600);
    expect(picture.top).toBeCloseTo(150);
  });

  it('degrades safely for zero-sized boxes or content', () => {
    expect(containRect({ left: 5, top: 5, width: 0, height: 0 }, 640, 480)).toEqual({ left: 5, top: 5, width: 0, height: 0 });
    expect(pointerToAim(10, 10, { left: 0, top: 0, width: 0, height: 0 }, 640, 480)).toMatchObject({
      aimX: Math.round(AIM_MAX / 2),
      inside: false,
    });
    // Unknown content size: the whole box is treated as the picture.
    expect(pointerToAim(10, 10, { left: 0, top: 0, width: 100, height: 100 }, 0, 0).aimX).toBe(Math.round(AIM_MAX * 0.1));
  });
});

describe('pointer to fixed-point aim', () => {
  const box: Box = { left: 100, top: 50, width: 1600, height: 600 }; // picture is 800x600 at left 500
  it('maps picture corners and centre exactly', () => {
    expect(pointerToAim(500, 50, box, 640, 480)).toEqual({ aimX: 0, aimY: 0, inside: true });
    expect(pointerToAim(1300, 650, box, 640, 480)).toEqual({ aimX: AIM_MAX, aimY: AIM_MAX, inside: true });
    const c = pointerToAim(900, 350, box, 640, 480);
    expect(c.aimX).toBe(Math.round(AIM_MAX / 2));
    expect(c.aimY).toBe(Math.round(AIM_MAX / 2));
  });

  it('clamps pointers over the letterbox bars to the picture edge and reports them as outside', () => {
    expect(pointerToAim(120, 100, box, 640, 480)).toEqual({ aimX: 0, aimY: Math.round((50 / 600) * AIM_MAX), inside: false });
    expect(pointerToAim(1690, 9999, box, 640, 480)).toEqual({ aimX: AIM_MAX, aimY: AIM_MAX, inside: false });
  });

  it('is independent of devicePixelRatio and zoom because it works in CSS pixels', () => {
    const point = { x: 733.37, y: 211.91 };
    const base = pointerToAim(point.x, point.y, box, 640, 480);
    for (const factor of [0.5, 1.25, 1.5, 2, 3]) {
      // The same physical spot under a different zoom: every CSS length scales by the factor.
      const scaled: Box = {
        left: box.left * factor,
        top: box.top * factor,
        width: box.width * factor,
        height: box.height * factor,
      };
      const result = pointerToAim(point.x * factor, point.y * factor, scaled, 640, 480);
      expect(Math.abs(result.aimX - base.aimX)).toBeLessThanOrEqual(1);
      expect(Math.abs(result.aimY - base.aimY)).toBeLessThanOrEqual(1);
    }
  });

  it('keeps sub-pixel precision for fractional rectangles on high-DPI displays', () => {
    const fractional: Box = { left: 0.25, top: 0.5, width: 1279.5, height: 719.25 };
    const left = pointerToAim(0.25, 0.5, fractional, 1280, 720);
    expect(left.aimY).toBe(0);
    const mid = pointerToAim(0.25 + 1279.5 / 2, 0.5 + 719.25 / 2, fractional, 1280, 720);
    expect(Math.abs(mid.aimX - AIM_MAX / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(mid.aimY - AIM_MAX / 2)).toBeLessThanOrEqual(1);
  });

  it('quantizes to 16 bits: neighbouring half-pixels are distinguishable on a large picture', () => {
    const big: Box = { left: 0, top: 0, width: 3840, height: 2160 };
    const a = pointerToAim(1000.0, 500, big, 3840, 2160).aimX;
    const b = pointerToAim(1000.5, 500, big, 3840, 2160).aimX;
    expect(b).toBeGreaterThan(a);
  });
});

describe('input state edges', () => {
  it('reports button edges once, with the full state attached', () => {
    const input = new InputState();
    expect(input.take()).toBeNull();

    input.setAim(1000, 2000);
    expect(input.take()).toMatchObject({ aimOnly: true, edges: 0, state: { aimX: 1000, aimY: 2000 } });
    expect(input.take()).toBeNull();

    input.setButton('trigger', true);
    expect(input.take()).toMatchObject({ edges: BUTTON_TRIGGER, aimOnly: false, state: { trigger: true } });
    expect(input.take()).toBeNull(); // holding the trigger is not a new edge

    input.setButton('trigger', false);
    input.setButton('reload', true);
    input.setButton('start', true);
    expect(input.take()).toMatchObject({ edges: BUTTON_TRIGGER | BUTTON_RELOAD | BUTTON_START });
  });

  it('collapses a press and release between emissions into no event', () => {
    const input = new InputState();
    input.setButton('trigger', true);
    input.setButton('trigger', false);
    expect(input.take()).toBeNull();
  });

  it('releaseAll flips held buttons off as edges', () => {
    const input = new InputState();
    input.setButton('trigger', true);
    input.setButton('start', true);
    input.take();
    input.releaseAll();
    expect(input.take()).toMatchObject({ edges: BUTTON_TRIGGER | BUTTON_START, state: { trigger: false, start: false } });
  });

  it('clamps and rounds aim', () => {
    const input = new InputState();
    input.setAim(-5, 99999.6);
    expect(input.snapshot()).toMatchObject({ aimX: 0, aimY: AIM_MAX });
  });
});
