// Pinned screenshots: sizing and opacity, kept pure for tests.

/** Smallest side of a pin, in logical pixels (the window's minimum size in pin.rs). */
export const PIN_MIN_SIDE = 48;
export const MIN_OPACITY = 0.2;
export const OPACITY_STEP = 0.1;

/**
 * Size after a scroll (or pinch) of `deltaY` on a pin showing an image of ratio `ratio`
 * (width / height): scaled smoothly, the ratio kept, the short side at least PIN_MIN_SIDE and
 * neither side past `max` logical pixels.
 */
export function scrollResize(w: number, h: number, deltaY: number, ratio: number, max: { w: number; h: number }) {
  const d = Math.max(-200, Math.min(200, deltaY));
  const r = ratio > 0 && Number.isFinite(ratio) ? ratio : w / h;
  // Width from the scaled current width, height from the ratio, so rounding never drifts.
  let nw = w * Math.exp(-d * 0.002);
  const minW = r >= 1 ? PIN_MIN_SIDE * r : PIN_MIN_SIDE;
  const maxW = Math.min(max.w, max.h * r);
  nw = Math.max(minW, Math.min(Math.max(minW, maxW), nw));
  return { w: Math.round(nw), h: Math.round(nw / r) };
}

/** Opacity one step up or down, between MIN_OPACITY and 1. */
export function stepOpacity(o: number, dir: 1 | -1): number {
  return Math.round(Math.min(1, Math.max(MIN_OPACITY, o + dir * OPACITY_STEP)) * 100) / 100;
}

/** Opacity for a digit key: 1 → 10% … 9 → 90%, 0 → 100% (never below MIN_OPACITY). */
export function opacityForDigit(d: number): number {
  return d === 0 ? 1 : Math.max(MIN_OPACITY, d / 10);
}
