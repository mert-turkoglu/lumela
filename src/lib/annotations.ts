import Konva from "konva";
import type { Box, Layout } from "./beautify";
import type { ToolStyle } from "./store";

// Annotation model. Coordinates are screenshot pixels relative to the (balanced) crop,
// so annotations stay on their content when padding, inset or ratio change.

export type ArrowStyle = "straight" | "curved" | "line" | "double";
export type ShapeKind = "rect" | "ellipse" | "highlight";
export type RedactMode = "solid" | "pixelate" | "blur";
export type PenMode = "pen" | "highlighter";

interface Base { id: string }
export interface ArrowAnn extends Base {
  kind: "arrow"; x1: number; y1: number; x2: number; y2: number;
  /** Control point for curved arrows. */
  cx: number; cy: number;
  style: ArrowStyle; color: string; width: number;
}
export interface ShapeAnn extends Base {
  kind: "shape"; shape: ShapeKind; x: number; y: number; w: number; h: number; color: string; width: number; filled: boolean;
}
export interface TextAnn extends Base { kind: "text"; x: number; y: number; text: string; color: string; size: number }
export interface RedactAnn extends Base { kind: "redact"; x: number; y: number; w: number; h: number; mode: RedactMode; color: string }
/** Numbered step marker. (x, y) is the centre, `size` the radius. */
export interface StepAnn extends Base { kind: "step"; x: number; y: number; n: number; color: string; size: number }
/** Freehand stroke. `points` is a flat [x0, y0, x1, y1, …] list. */
export interface PenAnn extends Base { kind: "pen"; points: number[]; color: string; width: number; highlighter: boolean }
export type Annotation = ArrowAnn | ShapeAnn | TextAnn | RedactAnn | StepAnn | PenAnn;

/** Pixels the redact effects read from. */
export interface RenderContext { source: CanvasImageSource & { width: number; height: number }; crop: Box }

export function newId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Default control point: the midpoint pushed sideways by 20% of the length. */
export function defaultControl(x1: number, y1: number, x2: number, y2: number): { cx: number; cy: number } {
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  return { cx: mx - (y2 - y1) * 0.2, cy: my + (x2 - x1) * 0.2 };
}

/** Rectangle from two corner points, with positive size. */
export function normRect(x1: number, y1: number, x2: number, y2: number) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

/** Bounding box of an annotation (text uses an estimate). */
export function bounds(a: Annotation): Box {
  switch (a.kind) {
    case "arrow": {
      const xs = [a.x1, a.x2, ...(a.style === "curved" ? [a.cx] : [])];
      const ys = [a.y1, a.y2, ...(a.style === "curved" ? [a.cy] : [])];
      const x = Math.min(...xs), y = Math.min(...ys);
      return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
    }
    case "step":
      return { x: a.x - a.size, y: a.y - a.size, w: a.size * 2, h: a.size * 2 };
    case "pen":
      return pointsBounds(a.points);
    case "text": {
      const lines = a.text.split("\n");
      return { x: a.x, y: a.y, w: Math.max(...lines.map((l) => l.length)) * a.size * 0.6, h: lines.length * a.size * 1.2 };
    }
    default:
      return { x: a.x, y: a.y, w: a.w, h: a.h };
  }
}

/** Moves an annotation by (dx, dy). */
export function translate(a: Annotation, dx: number, dy: number): Annotation {
  if (a.kind === "arrow") return { ...a, x1: a.x1 + dx, y1: a.y1 + dy, x2: a.x2 + dx, y2: a.y2 + dy, cx: a.cx + dx, cy: a.cy + dy };
  if (a.kind === "pen") return { ...a, points: a.points.map((v, i) => v + (i % 2 ? dy : dx)) };
  return { ...a, x: a.x + dx, y: a.y + dy };
}

// ------------------------------------------------------------------ pen strokes

/** Box around a flat point list (the line's centre, without its width). */
export function pointsBounds(points: number[]): Box {
  if (points.length < 2) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < points.length; i += 2) {
    x0 = Math.min(x0, points[i]); x1 = Math.max(x1, points[i]);
    y0 = Math.min(y0, points[i + 1]); y1 = Math.max(y1, points[i + 1]);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Adds (x, y) to a stroke unless it is closer than `minDist` to the last point, so long
 * strokes stay light in the saved history. Returns the same array when the point is skipped.
 */
export function appendPoint(points: number[], x: number, y: number, minDist: number): number[] {
  const n = points.length;
  if (n >= 2 && Math.hypot(x - points[n - 2], y - points[n - 1]) < minDist) return points;
  return [...points, x, y];
}

/** Thins a whole stroke the same way, always keeping the first and last points. */
export function thinPoints(points: number[], minDist: number): number[] {
  if (points.length <= 4) return points.slice();
  let out = points.slice(0, 2);
  for (let i = 2; i + 1 < points.length - 2; i += 2) out = appendPoint(out, points[i], points[i + 1], minDist);
  const lx = points[points.length - 2], ly = points[points.length - 1];
  const n = out.length;
  // The end point always stays: drop the kept point before it instead when they are too close.
  if (n >= 4 && Math.hypot(lx - out[n - 2], ly - out[n - 1]) < minDist) out = out.slice(0, -2);
  return [...out, lx, ly];
}

/** Total length of a stroke. */
export function strokeLength(points: number[]): number {
  let len = 0;
  for (let i = 2; i + 1 < points.length; i += 2) len += Math.hypot(points[i] - points[i - 2], points[i + 1] - points[i - 1]);
  return len;
}

/** Scales a stroke about (0, 0) and moves it, as the transformer does to its node. */
export function transformPoints(points: number[], sx: number, sy: number, dx: number, dy: number): number[] {
  return points.map((v, i) => (i % 2 ? v * sy + dy : v * sx + dx));
}

/** Opacity of a highlighter stroke (the same as the highlight shape, a little stronger for thin lines). */
export const HIGHLIGHTER_OPACITY = 0.4;

// ------------------------------------------------------------------ steps

/** Number for the next step marker: one more than the highest so far. */
export function nextStepNumber(list: Annotation[]): number {
  return list.reduce((n, a) => (a.kind === "step" ? Math.max(n, a.n) : n), 0) + 1;
}

/** Renumbers step markers 1, 2, 3, … keeping their order, so deleting one leaves no gap. */
export function renumberSteps(list: Annotation[]): Annotation[] {
  const steps = list.filter((a): a is StepAnn => a.kind === "step").sort((a, b) => a.n - b.n);
  const numbers = new Map(steps.map((a, i) => [a.id, i + 1]));
  if (steps.every((a) => a.n === numbers.get(a.id))) return list;
  return list.map((a) => (a.kind === "step" ? { ...a, n: numbers.get(a.id)! } : a));
}

/** Black or white number on a marker filled with `hex`, based on its relative luminance. */
export function contrastText(hex: string): "#000000" | "#ffffff" {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return "#ffffff";
  const v = parseInt(m[1], 16);
  const lin = (c: number) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const l = 0.2126 * lin((v >> 16) & 255) + 0.7152 * lin((v >> 8) & 255) + 0.0722 * lin(v & 255);
  // The strict WCAG crossover (≈0.18) would put black on the default red; bold white digits on
  // saturated reds, blues and purples read well, so black is kept for light fills (yellow, white, light green).
  return l > 0.4 ? "#000000" : "#ffffff";
}

/** Font size for a step number so that one, two or three digits fit inside the circle. */
export function stepFontSize(n: number, radius: number): number {
  const digits = String(n).length;
  return radius * (digits === 1 ? 1.15 : digits === 2 ? 0.95 : 0.72);
}

function redactCanvas(a: RedactAnn, rc: RenderContext): HTMLCanvasElement {
  const w = Math.max(1, Math.round(a.w)), h = Math.max(1, Math.round(a.h));
  const out = document.createElement("canvas");
  out.width = w; out.height = h;
  const ctx = out.getContext("2d")!;
  const sx = rc.crop.x + a.x, sy = rc.crop.y + a.y;
  if (a.mode === "pixelate") {
    const block = Math.max(6, Math.round(Math.min(w, h) / 6), Math.round(Math.max(rc.crop.w, rc.crop.h) / 160));
    const tw = Math.max(1, Math.ceil(w / block)), th = Math.max(1, Math.ceil(h / block));
    const tiny = document.createElement("canvas");
    tiny.width = tw; tiny.height = th;
    const t = tiny.getContext("2d")!;
    t.imageSmoothingEnabled = true;
    t.drawImage(rc.source, sx, sy, a.w, a.h, 0, 0, tw, th);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tiny, 0, 0, tw, th, 0, 0, w, h);
  } else {
    const r = Math.max(6, Math.round(Math.min(w, h) / 4));
    // Fill first so the blurred edges never show transparency.
    ctx.fillStyle = a.color;
    ctx.fillRect(0, 0, w, h);
    ctx.filter = `blur(${r}px)`;
    ctx.drawImage(rc.source, sx - r, sy - r, a.w + 2 * r, a.h + 2 * r, -r, -r, w + 2 * r, h + 2 * r);
  }
  return out;
}

/** Builds the Konva node for one annotation. Shared by the live editor and export. */
export function buildNode(a: Annotation, rc: RenderContext | null): Konva.Shape {
  const common = { id: a.id, name: "annotation" };
  switch (a.kind) {
    case "arrow": {
      const pts = a.style === "curved" ? [a.x1, a.y1, a.cx, a.cy, a.x2, a.y2] : [a.x1, a.y1, a.x2, a.y2];
      const head = a.width * 3.4;
      const cfg = {
        ...common, points: pts, stroke: a.color, fill: a.color, strokeWidth: a.width,
        tension: a.style === "curved" ? 0.5 : 0, lineCap: "round" as const, lineJoin: "round" as const, hitStrokeWidth: Math.max(16, a.width * 3),
      };
      if (a.style === "line") return new Konva.Line(cfg);
      return new Konva.Arrow({ ...cfg, pointerLength: head, pointerWidth: head, pointerAtBeginning: a.style === "double" });
    }
    case "shape": {
      if (a.shape === "highlight") {
        return new Konva.Rect({ ...common, x: a.x, y: a.y, width: a.w, height: a.h, fill: a.color, opacity: 0.35, cornerRadius: 2 });
      }
      const fill = a.filled ? a.color : undefined;
      // Hollow shapes are hit only on their outline; widen it so they are easy to grab.
      const hitStrokeWidth = Math.max(14, a.width * 3);
      if (a.shape === "ellipse") {
        return new Konva.Ellipse({
          ...common, x: a.x + a.w / 2, y: a.y + a.h / 2, radiusX: a.w / 2, radiusY: a.h / 2,
          stroke: a.color, strokeWidth: a.width, fill, hitStrokeWidth,
        });
      }
      return new Konva.Rect({
        ...common, x: a.x, y: a.y, width: a.w, height: a.h, stroke: a.color, strokeWidth: a.width, fill, cornerRadius: a.width, hitStrokeWidth,
      });
    }
    case "text":
      return new Konva.Text({
        ...common, x: a.x, y: a.y, text: a.text || " ", fill: a.color, fontSize: a.size, lineHeight: 1.2,
        fontFamily: "Segoe UI, system-ui, sans-serif", fontStyle: "600",
        shadowColor: "rgba(0,0,0,0.25)", shadowBlur: a.size * 0.15, shadowOffsetY: a.size * 0.04,
      });
    case "step": {
      const r = a.size;
      const label = String(a.n);
      const textColor = contrastText(a.color);
      const fontSize = stepFontSize(a.n, r);
      // One shape (not a group) so selection, dragging and the transformer treat it like the others.
      // Its box is the circle's bounding square, so (x, y) is the top-left corner.
      return new Konva.Shape({
        ...common, x: a.x - r, y: a.y - r, width: r * 2, height: r * 2, fill: a.color,
        shadowColor: "rgba(0,0,0,0.3)", shadowBlur: r * 0.35, shadowOffsetY: r * 0.08,
        sceneFunc: (ctx, shape) => {
          ctx.beginPath();
          ctx.arc(r, r, r, 0, Math.PI * 2);
          ctx.closePath();
          ctx.fillStrokeShape(shape);
          ctx.setAttr("shadowColor", "transparent");
          ctx.setAttr("fillStyle", textColor);
          ctx.setAttr("font", `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`);
          ctx.setAttr("textAlign", "center");
          ctx.setAttr("textBaseline", "middle");
          ctx.fillText(label, r, r + fontSize * 0.04);
        },
        hitFunc: (ctx, shape) => {
          ctx.beginPath();
          ctx.arc(r, r, r, 0, Math.PI * 2);
          ctx.closePath();
          ctx.fillStrokeShape(shape);
        },
      });
    }
    case "pen":
      return new Konva.Line({
        ...common, points: a.points.length === 2 ? [...a.points, ...a.points] : a.points,
        stroke: a.color, strokeWidth: a.width, tension: 0.4, lineCap: "round", lineJoin: "round",
        hitStrokeWidth: Math.max(16, a.width * 2),
        ...(a.highlighter ? { opacity: HIGHLIGHTER_OPACITY, lineCap: "square" as const } : {}),
      });
    case "redact": {
      // Keep the complete box as the node geometry. populate() clips it to the image,
      // so dragging and resizing never replace the stored box with its visible slice.
      const at = { x: a.x, y: a.y, width: a.w, height: a.h };
      if (a.mode === "solid" || !rc) return new Konva.Rect({ ...common, ...at, fill: a.color });
      const img = redactCanvas(a, rc);
      return new Konva.Image({
        ...common, ...at, image: img,
      });
    }
  }
}

/** Builds a full-size redaction node inside an image-anchored clipping group. */
export function buildClippedRedaction(a: RedactAnn, rc: RenderContext): Konva.Group {
  const clip = new Konva.Group({ clip: { x: 0, y: 0, width: rc.crop.w, height: rc.crop.h } });
  const annotation = new Konva.Group({
    id: a.id, name: "annotation", x: a.x, y: a.y, width: a.w, height: a.h,
  });
  const node = buildNode(a, rc);
  node.position({ x: 0, y: 0 });
  node.id("");
  node.name("redaction");
  annotation.add(node);
  clip.add(annotation);
  return clip;
}

/** Fills `layer` with the annotations, placed at the screenshot's position in the layout. */
export function populate(layer: Konva.Layer, annotations: Annotation[], L: Layout, rc: RenderContext | null): Konva.Group {
  layer.destroyChildren();
  const group = new Konva.Group({ x: L.image.x, y: L.image.y, name: "annotations" });
  for (const a of annotations) {
    if (a.kind === "redact" && rc) group.add(buildClippedRedaction(a, rc));
    else group.add(buildNode(a, rc));
  }
  layer.add(group);
  return group;
}

/** Draws the annotations onto an already rendered composite (`target` is L × scale pixels). */
export function drawAnnotations(target: HTMLCanvasElement, annotations: Annotation[], L: Layout, rc: RenderContext, scale = 1) {
  if (annotations.length === 0) return;
  const container = document.createElement("div");
  const stage = new Konva.Stage({ container, width: L.width, height: L.height });
  try {
    const layer = new Konva.Layer();
    stage.add(layer);
    populate(layer, annotations, L, rc);
    const ctx = target.getContext("2d")!;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer.toCanvas({ pixelRatio: scale }), 0, 0, target.width, target.height);
    ctx.restore();
  } finally {
    stage.destroy();
  }
}

// ------------------------------------------------------------------ history

/** Undo history of the editor's document (annotations, crop, …). */
export interface History<T = Annotation[]> { past: T[]; present: T; future: T[] }
export type HistoryAction<T = Annotation[]> =
  | { type: "commit"; next: T }
  /** Changes the present without a new undo step (e.g. typing into a text just created). */
  | { type: "replace"; next: T }
  | { type: "undo" } | { type: "redo" } | { type: "reset"; next: T };

export const emptyHistory: History = { past: [], present: [], future: [] };

export function historyReducer<T>(h: History<T>, a: HistoryAction<T>): History<T> {
  switch (a.type) {
    case "commit":
      if (a.next === h.present) return h;
      return { past: [...h.past, h.present].slice(-200), present: a.next, future: [] };
    case "replace":
      return { ...h, present: a.next };
    case "undo":
      if (h.past.length === 0) return h;
      return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] };
    case "redo":
      if (h.future.length === 0) return h;
      return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) };
    case "reset":
      return { past: [], present: a.next, future: [] };
  }
}

/** Applies tool style changes to an existing annotation. `unit` scales reference widths. */
export function applyStyle(a: Annotation, s: Partial<ToolStyle>, unit: number): Annotation {
  switch (a.kind) {
    case "arrow": {
      const next = {
        ...a,
        color: s.arrowColor ?? a.color,
        width: s.arrowWidth !== undefined ? s.arrowWidth * unit : a.width,
        style: s.arrowStyle ?? a.style,
      };
      // Switching to curved starts from a gentle default bend.
      if (s.arrowStyle === "curved" && a.style !== "curved") Object.assign(next, defaultControl(a.x1, a.y1, a.x2, a.y2));
      return next;
    }
    case "text":
      return { ...a, color: s.textColor ?? a.color, size: s.textSize !== undefined ? s.textSize * unit : a.size };
    case "shape":
      return {
        ...a,
        shape: s.shapeKind ?? a.shape,
        color: s.shapeColor ?? a.color,
        width: s.shapeWidth !== undefined ? s.shapeWidth * unit : a.width,
        filled: s.shapeFilled ?? a.filled,
      };
    case "redact":
      return { ...a, mode: s.redactMode ?? a.mode, color: s.redactColor ?? a.color };
    case "step":
      return { ...a, color: s.stepColor ?? a.color, size: s.stepSize !== undefined ? s.stepSize * unit : a.size };
    case "pen": {
      // Pen and highlighter keep their own colour and width; the stroke follows the mode it ends up in.
      const highlighter = s.penMode !== undefined ? s.penMode === "highlighter" : a.highlighter;
      const color = highlighter ? s.highlighterColor : s.penColor;
      const width = highlighter ? s.highlighterWidth : s.penWidth;
      return { ...a, highlighter, color: color ?? a.color, width: width !== undefined ? width * unit : a.width };
    }
  }
}

/** Moves the given ids to the front (end of the list) or back (start). */
export function reorder(list: Annotation[], ids: Set<string>, toFront: boolean): Annotation[] {
  const picked = list.filter((a) => ids.has(a.id));
  const rest = list.filter((a) => !ids.has(a.id));
  return toFront ? [...rest, ...picked] : [...picked, ...rest];
}
