// Crop geometry. A crop is a rectangle of the full screenshot, in image pixels.
// Annotations are stored relative to the crop in effect, so changing it shifts them.
import { Annotation, translate } from "./annotations";
import type { Box } from "./beautify";

/** Smallest crop side, in image pixels. */
export const MIN_CROP = 8;

export type CropHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export const CROP_HANDLES: CropHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/** Rounds to whole pixels and keeps the box inside a w × h image, at least MIN_CROP a side. */
export function clampCrop(b: Box, w: number, h: number): Box {
  const minW = Math.min(MIN_CROP, w), minH = Math.min(MIN_CROP, h);
  let x0 = Math.round(Math.min(b.x, b.x + b.w)), y0 = Math.round(Math.min(b.y, b.y + b.h));
  let x1 = Math.round(Math.max(b.x, b.x + b.w)), y1 = Math.round(Math.max(b.y, b.y + b.h));
  x0 = Math.max(0, Math.min(x0, w - minW)); y0 = Math.max(0, Math.min(y0, h - minH));
  x1 = Math.min(w, Math.max(x1, x0 + minW)); y1 = Math.min(h, Math.max(y1, y0 + minH));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** A crop dragged out from one corner to another (any direction). */
export function cropFromDrag(x1: number, y1: number, x2: number, y2: number, w: number, h: number): Box {
  return clampCrop({ x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) }, w, h);
}

/** Moves the box by (dx, dy) without leaving the image or changing its size. */
export function moveCrop(b: Box, dx: number, dy: number, w: number, h: number): Box {
  const x = Math.max(0, Math.min(w - b.w, Math.round(b.x + dx)));
  const y = Math.max(0, Math.min(h - b.h, Math.round(b.y + dy)));
  return { ...b, x, y };
}

/**
 * Drags one handle by (dx, dy). The opposite edges stay put; an edge cannot pass the
 * opposite one (it stops MIN_CROP short) or leave the image.
 */
export function resizeCrop(b: Box, handle: CropHandle, dx: number, dy: number, w: number, h: number): Box {
  const minW = Math.min(MIN_CROP, w), minH = Math.min(MIN_CROP, h);
  let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
  if (handle.includes("w")) x0 = Math.max(0, Math.min(x1 - minW, x0 + dx));
  if (handle.includes("e")) x1 = Math.min(w, Math.max(x0 + minW, x1 + dx));
  if (handle.includes("n")) y0 = Math.max(0, Math.min(y1 - minH, y0 + dy));
  if (handle.includes("s")) y1 = Math.min(h, Math.max(y0 + minH, y1 + dy));
  return clampCrop({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, w, h);
}

export const sameBox = (a: Box | null | undefined, b: Box | null | undefined) =>
  !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/**
 * Annotations moved from one crop to another so they stay over the same image pixels:
 * a point at crop-relative p is at image p + from, which is p + from − to relative to `to`.
 */
export function shiftAnnotations(list: Annotation[], from: Box, to: Box): Annotation[] {
  const dx = from.x - to.x, dy = from.y - to.y;
  if (dx === 0 && dy === 0) return list;
  return list.map((a) => translate(a, dx, dy));
}

/** The crop in effect: the person's own when set (it replaces auto-balance), else the automatic one. */
export function effectiveCrop(user: Box | null | undefined, automatic: Box, w: number, h: number): Box {
  return user ? clampCrop(user, w, h) : automatic;
}

/** A saved crop from a history entry, or null when it is missing or not a box. */
export function parseSavedCrop(v: unknown): Box | null {
  if (!v || typeof v !== "object") return null;
  const b = v as Record<string, unknown>;
  const ok = ["x", "y", "w", "h"].every((k) => typeof b[k] === "number" && Number.isFinite(b[k]));
  return ok && (b.w as number) > 0 && (b.h as number) > 0 ? { x: b.x as number, y: b.y as number, w: b.w as number, h: b.h as number } : null;
}
