import { quantizeAim } from '@hod1/shared';

/** Axis-aligned rectangle in CSS pixels, viewport coordinates (same space as PointerEvent.clientX/Y). */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The picture rectangle inside `box` when content of aspect `contentWidth:contentHeight`
 * is drawn like CSS `object-fit: contain; object-position: 50% 50%` (letterbox/pillarbox).
 */
export function containRect(box: Box, contentWidth: number, contentHeight: number): Box {
  if (!(box.width > 0) || !(box.height > 0) || !(contentWidth > 0) || !(contentHeight > 0)) {
    return { left: box.left, top: box.top, width: Math.max(0, box.width), height: Math.max(0, box.height) };
  }
  const scale = Math.min(box.width / contentWidth, box.height / contentHeight);
  const width = contentWidth * scale;
  const height = contentHeight * scale;
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
  };
}

export interface AimResult {
  /** 16-bit fixed point, 0..65535 across the game picture. */
  aimX: number;
  aimY: number;
  /** False when the pointer is over the letterbox bars (aim is clamped to the picture edge). */
  inside: boolean;
}

/**
 * Map a pointer position to normalized, quantized aim inside the letterboxed game picture.
 *
 * `clientX/clientY` and `box` (from getBoundingClientRect) are both CSS pixels in viewport
 * space, so devicePixelRatio, browser zoom and CSS transforms cancel out: the result is a
 * fraction of the displayed picture, never of the canvas backing store. Sub-pixel (fractional)
 * pointer coordinates on high-DPI displays are used unrounded before the final quantization.
 */
export function pointerToAim(
  clientX: number,
  clientY: number,
  box: Box,
  contentWidth: number,
  contentHeight: number,
): AimResult {
  const picture = containRect(box, contentWidth, contentHeight);
  if (!(picture.width > 0) || !(picture.height > 0)) {
    return { aimX: quantizeAim(0.5), aimY: quantizeAim(0.5), inside: false };
  }
  const nx = (clientX - picture.left) / picture.width;
  const ny = (clientY - picture.top) / picture.height;
  return {
    aimX: quantizeAim(nx),
    aimY: quantizeAim(ny),
    inside: nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1,
  };
}

/**
 * Content box of an element in viewport CSS pixels (excludes its border).
 * The game canvas has no padding by stylesheet, so only the border is considered.
 */
export function elementContentBox(el: HTMLElement): Box {
  const r = el.getBoundingClientRect();
  const bx = el.clientLeft;
  const by = el.clientTop;
  return { left: r.left + bx, top: r.top + by, width: el.clientWidth || r.width, height: el.clientHeight || r.height };
}
