// Editor zoom. The preview normally fits the window (never above 100%); zooming sets an
// explicit scale, from MIN_ZOOM up to what the browser can hold as one canvas.

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
/** Steps for Ctrl+= / Ctrl+-. */
export const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
/** Largest canvas side browsers accept, and a pixel budget well under their area limits. */
export const MAX_CANVAS_SIDE = 16384;
export const MAX_CANVAS_PIXELS = 100_000_000;

/**
 * Highest zoom for a `w` × `h` layout at device pixel ratio `dpr`: the preview canvas and the
 * annotation stage are layout × zoom × dpr device pixels, which must stay within browser limits.
 */
export function maxZoomFor(w: number, h: number, dpr: number): number {
  const d = Math.max(1, dpr);
  const bySide = MAX_CANVAS_SIDE / (Math.max(w, h) * d);
  const byArea = Math.sqrt(MAX_CANVAS_PIXELS / (w * h)) / d;
  return Math.max(0.01, Math.min(MAX_ZOOM, bySide, byArea));
}

/** A zoom within [min(fit, MIN_ZOOM), max]. */
export function clampZoom(z: number, fit: number, max: number): number {
  const lo = Math.min(fit, MIN_ZOOM);
  const hi = Math.max(lo, max);
  return Math.min(hi, Math.max(lo, Number.isFinite(z) ? z : fit));
}

/** The next step above (dir 1) or below (dir -1) the current zoom. Fit counts as one of the stops. */
export function stepZoom(current: number, dir: 1 | -1, fit: number): number {
  const stops = [...new Set([...ZOOM_STEPS, fit])].sort((a, b) => a - b);
  const eps = 1e-6;
  if (dir > 0) return stops.find((s) => s > current + eps) ?? stops[stops.length - 1];
  return [...stops].reverse().find((s) => s < current - eps) ?? stops[0];
}

/** Zoom after a Ctrl+wheel (or trackpad pinch) by `deltaY`; smooth, symmetric in and out. */
export function wheelZoom(current: number, deltaY: number): number {
  const d = Math.max(-200, Math.min(200, deltaY));
  return current * Math.exp(-d * 0.002);
}

/**
 * Scroll offset that keeps a layout point under the same screen point after zooming:
 * `pointer` is the cursor relative to the scroll viewport, `contentOrigin` where layout (0, 0)
 * is in the scrolled content, `layoutPoint` the point under the cursor in layout units.
 */
export function anchoredScroll(pointer: number, contentOrigin: number, layoutPoint: number, zoom: number): number {
  return contentOrigin + layoutPoint * zoom - pointer;
}

export const zoomPercent = (z: number) => `${Math.round(z * 100)}%`;
