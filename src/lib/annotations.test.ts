import { describe, expect, it } from "vitest";
import Konva from "konva";
import {
  Annotation, applyStyle, bounds, buildClippedRedaction, buildNode, contrastText, defaultControl, emptyHistory, historyReducer,
  nextStepNumber, normRect, populate, renumberSteps, reorder, stepFontSize, translate,
  appendPoint, HIGHLIGHTER_OPACITY, pointsBounds, strokeLength, thinPoints, transformPoints,
} from "./annotations";
import type { Layout } from "./beautify";

const rect = (id: string): Annotation => ({ id, kind: "shape", shape: "rect", x: 0, y: 0, w: 10, h: 10, color: "#f00", width: 2, filled: false });
const step = (id: string, n: number): Annotation => ({ id, kind: "step", x: 50, y: 40, n, color: "#ff3b30", size: 18 });
const numbers = (list: Annotation[]) => list.map((a) => (a.kind === "step" ? a.n : null));

describe("steps", () => {
  it("numbers new markers after the highest one", () => {
    expect(nextStepNumber([])).toBe(1);
    expect(nextStepNumber([rect("r")])).toBe(1);
    expect(nextStepNumber([step("a", 1), rect("r"), step("b", 2)])).toBe(3);
  });

  it("closes the gap when a marker is deleted", () => {
    const list = [step("a", 1), step("b", 2), step("c", 3)];
    expect(numbers(renumberSteps(list.filter((a) => a.id !== "b")))).toEqual([1, 2]);
    expect(nextStepNumber(renumberSteps(list.filter((a) => a.id !== "b")))).toBe(3);
  });

  it("keeps the step order, not the layer order, and leaves other annotations alone", () => {
    // Layer order changed with bring-to-front: 3 is drawn before 1.
    const list = [step("c", 3), rect("r"), step("a", 1)];
    const out = renumberSteps(list);
    expect(numbers(out)).toEqual([2, null, 1]);
    expect(out[1]).toBe(list[1]);
  });

  it("returns the same list when the numbering has no gaps", () => {
    const list = [step("a", 1), step("b", 2)];
    expect(renumberSteps(list)).toBe(list);
  });

  it("uses a bounding box around the centre and moves the centre", () => {
    const a = step("a", 1);
    expect(bounds(a)).toEqual({ x: 32, y: 22, w: 36, h: 36 });
    expect(translate(a, 5, -5)).toMatchObject({ x: 55, y: 35 });
  });

  it("restyles colour and size", () => {
    expect(applyStyle(step("a", 1), { stepColor: "#0a84ff", stepSize: 10 }, 2)).toMatchObject({ color: "#0a84ff", size: 20, n: 1 });
  });

  it("picks a readable number colour", () => {
    expect(contrastText("#ffcc00")).toBe("#000000");
    expect(contrastText("#ffffff")).toBe("#000000");
    expect(contrastText("#ff3b30")).toBe("#ffffff");
    expect(contrastText("#111111")).toBe("#ffffff");
    expect(contrastText("not a colour")).toBe("#ffffff");
  });

  it("shrinks the font for longer numbers so they fit in the circle", () => {
    expect(stepFontSize(9, 20)).toBeGreaterThan(stepFontSize(10, 20));
    expect(stepFontSize(10, 20)).toBeGreaterThan(stepFontSize(100, 20));
  });
});

describe("geometry", () => {
  it("normalises rectangles drawn in any direction", () => {
    expect(normRect(10, 20, 4, 5)).toEqual({ x: 4, y: 5, w: 6, h: 15 });
  });
  it("puts the curve control beside the midpoint", () => {
    expect(defaultControl(0, 0, 100, 0)).toEqual({ cx: 50, cy: 20 });
  });
  it("translates arrows including the control point", () => {
    const a: Annotation = { id: "a", kind: "arrow", x1: 0, y1: 0, x2: 10, y2: 0, cx: 5, cy: 2, style: "curved", color: "#000", width: 2 };
    expect(translate(a, 3, 4)).toMatchObject({ x1: 3, y1: 4, x2: 13, y2: 4, cx: 8, cy: 6 });
    expect(bounds(a)).toEqual({ x: 0, y: 0, w: 10, h: 2 });
  });
});

describe("redactions at the image edge", () => {
  const crop = { x: 0, y: 0, w: 100, h: 50 };
  const red = (x: number, y: number, w: number, h: number) => ({ id: "r", kind: "redact" as const, x, y, w, h, mode: "solid" as const, color: "#000" });
  const rc = { source: { width: 100, height: 50 } as CanvasImageSource & { width: number; height: number }, crop };

  it("clips the drawing while preserving the full selectable box at the image edge", () => {
    const clip = buildClippedRedaction(red(90, 10, 20, 10), rc);
    const annotation = clip.findOne<Konva.Group>(".annotation")!;
    const node = annotation.getChildren()[0] as Konva.Rect;

    expect(clip.getAttr("clip")).toEqual({ x: 0, y: 0, width: 100, height: 50 });
    expect(annotation.position()).toEqual({ x: 90, y: 10 });
    expect(annotation.size()).toEqual({ width: 20, height: 10 });
    expect(node.position()).toEqual({ x: 0, y: 0 });
    expect(node.size()).toEqual({ width: 20, height: 10 });
  });

  it("keeps a redaction's geometry when it is dragged completely outside the image", () => {
    const clip = buildClippedRedaction(red(120, 60, 20, 10), rc);
    const annotation = clip.findOne<Konva.Group>(".annotation")!;
    const node = annotation.getChildren()[0] as Konva.Rect;

    expect(annotation.position()).toEqual({ x: 120, y: 60 });
    expect(annotation.size()).toEqual({ width: 20, height: 10 });
    expect(node.size()).toEqual({ width: 20, height: 10 });
  });
});

describe("history", () => {
  it("undoes and redoes commits", () => {
    let h = historyReducer(emptyHistory, { type: "commit", next: [rect("a")] });
    h = historyReducer(h, { type: "commit", next: [rect("a"), rect("b")] });
    h = historyReducer(h, { type: "undo" });
    expect(h.present.map((a) => a.id)).toEqual(["a"]);
    h = historyReducer(h, { type: "redo" });
    expect(h.present.map((a) => a.id)).toEqual(["a", "b"]);
  });
  it("drops the redo stack on a new commit and ignores undo at the start", () => {
    let h = historyReducer(emptyHistory, { type: "commit", next: [rect("a")] });
    h = historyReducer(h, { type: "undo" });
    h = historyReducer(h, { type: "commit", next: [rect("c")] });
    expect(h.future).toEqual([]);
    expect(historyReducer(emptyHistory, { type: "undo" })).toBe(emptyHistory);
  });
});

describe("applyStyle", () => {
  it("scales widths by the unit and only touches given fields", () => {
    const r = applyStyle(rect("a"), { shapeWidth: 3, shapeColor: "#00f" }, 2);
    expect(r).toMatchObject({ width: 6, color: "#00f", shape: "rect", filled: false });
  });
  it("gives an arrow a bend when switched to curved", () => {
    const a: Annotation = { id: "a", kind: "arrow", x1: 0, y1: 0, x2: 100, y2: 0, cx: 0, cy: 0, style: "straight", color: "#000", width: 2 };
    expect(applyStyle(a, { arrowStyle: "curved" }, 1)).toMatchObject({ style: "curved", cx: 50, cy: 20 });
  });
  it("ignores fields of other kinds", () => {
    const t: Annotation = { id: "t", kind: "text", x: 0, y: 0, text: "hi", color: "#000", size: 20 };
    expect(applyStyle(t, { arrowColor: "#f00" }, 1)).toEqual(t);
  });
});

describe("reorder", () => {
  it("moves selection to front or back", () => {
    const list = ["a", "b", "c"].map(rect);
    expect(reorder(list, new Set(["a"]), true).map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect(reorder(list, new Set(["c"]), false).map((x) => x.id)).toEqual(["c", "a", "b"]);
  });
});

describe("redactions at the image edge: populate", () => {
  // Konva layers need a canvas, which the node test environment does not have. populate() only
  // calls destroyChildren() and add() on the layer, so a group stands in for it.
  const fakeLayer = () => new Konva.Group() as unknown as Konva.Layer;
  const crop = { x: 30, y: 20, w: 100, h: 50 };
  const rc = { source: { width: 400, height: 300 } as CanvasImageSource & { width: number; height: number }, crop };
  const L = { width: 300, height: 200, image: { x: 40, y: 25, w: 100, h: 50 } } as unknown as Layout;
  const red = (id: string, x: number, y: number, w = 20, h = 10): Annotation =>
    ({ id, kind: "redact", x, y, w, h, mode: "solid", color: "#000" });
  const arrow = (id: string): Annotation =>
    ({ id, kind: "arrow", x1: 0, y1: 0, x2: 10, y2: 10, cx: 5, cy: 0, style: "straight", color: "#f00", width: 2 });

  it("anchors the annotations at the image and clips each redaction to the crop size", () => {
    const group = populate(fakeLayer(), [red("r", 90, 40)], L, rc);
    expect(group.position()).toEqual({ x: 40, y: 25 });
    const clip = group.getChildren()[0] as Konva.Group;
    // The clip is in image coordinates, so the crop's own offset in the source does not move it.
    expect(clip.getAttr("clip")).toEqual({ x: 0, y: 0, width: 100, height: 50 });
  });

  it("leaves other annotations unwrapped and keeps the stacking order", () => {
    const list = [rect("a"), red("r1", 5, 5), arrow("b"), red("r2", 95, 45), step("c", 1)];
    const group = populate(fakeLayer(), list, L, rc);
    const top = group.getChildren();
    expect(top).toHaveLength(5);
    expect(top.map((n) => (n instanceof Konva.Group ? n.findOne(".annotation")!.id() : n.id()))).toEqual(["a", "r1", "b", "r2", "c"]);
    expect(top[0]).toBeInstanceOf(Konva.Rect);
    expect(top[2]).toBeInstanceOf(Konva.Arrow);
    expect((top[1] as Konva.Group).getAttr("clip")).toBeDefined();
    expect((top[3] as Konva.Group).getAttr("clip")).toBeDefined();
  });

  it("gives every annotation exactly one node named annotation, found at any depth", () => {
    const list = [rect("a"), red("r1", 5, 5), red("r2", -10, -10), step("c", 1)];
    const group = populate(fakeLayer(), list, L, rc);
    const ids = group.find(".annotation").map((n) => n.id());
    expect(ids.sort()).toEqual(["a", "c", "r1", "r2"]);
  });

  it("does not repeat the redaction id on the inner node, so a click resolves to the wrapper", () => {
    const group = populate(fakeLayer(), [red("r", 10, 10)], L, rc);
    const wrapper = group.findOne<Konva.Group>("#r")!;
    expect(wrapper).toBeInstanceOf(Konva.Group);
    expect(group.find("#r")).toHaveLength(1);
    const inner = wrapper.getChildren()[0];
    expect(inner.id()).toBe("");
    expect(inner.hasName("redaction")).toBe(true);
    expect(inner.hasName("annotation")).toBe(false);
    // AnnotationLayer walks up from the clicked node to the first ".annotation".
    expect(inner.findAncestor(".annotation")?.id()).toBe("r");
  });

  it("keeps a redaction off the top-left edge whole", () => {
    const group = populate(fakeLayer(), [red("r", -15, -5, 40, 20)], L, rc);
    const wrapper = group.findOne<Konva.Group>("#r")!;
    expect(wrapper.position()).toEqual({ x: -15, y: -5 });
    expect(wrapper.size()).toEqual({ width: 40, height: 20 });
    expect(wrapper.getClientRect({ skipTransform: true })).toMatchObject({ x: 0, y: 0, width: 40, height: 20 });
  });

  it("does not clip redactions when there is no render context", () => {
    const group = populate(fakeLayer(), [red("r", 90, 40)], L, null);
    const node = group.getChildren()[0];
    expect(node).toBeInstanceOf(Konva.Rect);
    expect(node.id()).toBe("r");
    expect(node.hasName("annotation")).toBe(true);
  });

  it("replaces what was on the layer before", () => {
    const layer = fakeLayer();
    populate(layer, [red("old", 0, 0)], L, rc);
    populate(layer, [red("new", 0, 0)], L, rc);
    expect(layer.getChildren()).toHaveLength(1);
    expect(layer.findOne("#old")).toBeUndefined();
    expect(layer.findOne("#new")).toBeDefined();
  });

  it("gives the transformer the box to scale: width and height times the scale", () => {
    // transformend stores x, y and width() * scaleX(), height() * scaleY() for redactions.
    const wrapper = populate(fakeLayer(), [red("r", 90, 40, 20, 10)], L, rc).findOne<Konva.Group>("#r")!;
    wrapper.scale({ x: 2, y: 3 });
    expect(wrapper.width() * wrapper.scaleX()).toBe(40);
    expect(wrapper.height() * wrapper.scaleY()).toBe(30);
  });

  it("moves the wrapper on drag the same way translate moves the model", () => {
    const a = red("r", 90, 40);
    const wrapper = populate(fakeLayer(), [a], L, rc).findOne<Konva.Group>("#r")!;
    wrapper.position({ x: wrapper.x() + 25, y: wrapper.y() - 7 });
    const moved = translate(a, 25, -7);
    expect(bounds(moved)).toEqual({ x: wrapper.x(), y: wrapper.y(), w: 20, h: 10 });
  });

  it("keeps the model box when a redaction is fully outside the image", () => {
    expect(bounds(red("r", 500, -200))).toEqual({ x: 500, y: -200, w: 20, h: 10 });
    expect(bounds(translate(red("r", 95, 45), 1000, 1000))).toEqual({ x: 1095, y: 1045, w: 20, h: 10 });
  });
});

describe("buildNode for solid redactions", () => {
  it("uses the full box and the shared id and name", () => {
    const node = buildNode({ id: "r", kind: "redact", x: 90, y: 40, w: 20, h: 10, mode: "solid", color: "#123456" }, null) as Konva.Rect;
    expect(node).toBeInstanceOf(Konva.Rect);
    expect(node.position()).toEqual({ x: 90, y: 40 });
    expect(node.size()).toEqual({ width: 20, height: 10 });
    expect(node.fill()).toBe("#123456");
    expect(node.id()).toBe("r");
    expect(node.hasName("annotation")).toBe(true);
  });

  it("draws pixelate and blur as a solid box when there is no image to sample", () => {
    for (const mode of ["pixelate", "blur"] as const) {
      const node = buildNode({ id: "r", kind: "redact", x: 0, y: 0, w: 5, h: 5, mode, color: "#000" }, null);
      expect(node).toBeInstanceOf(Konva.Rect);
    }
  });
});

describe("pen strokes", () => {
  const pen = (points: number[], highlighter = false): Annotation => ({ id: "p", kind: "pen", points, color: "#ff3b30", width: 4, highlighter });

  it("skips points closer than the minimum distance to the last one", () => {
    let pts = [0, 0];
    for (const [x, y] of [[0.5, 0.5], [1, 1], [3, 0], [3.5, 0], [6, 0]]) pts = appendPoint(pts, x, y, 2);
    expect(pts).toEqual([0, 0, 3, 0, 6, 0]);
  });

  it("returns the same array when a point is skipped, so callers can tell", () => {
    const pts = [0, 0];
    expect(appendPoint(pts, 1, 0, 2)).toBe(pts);
    expect(appendPoint(pts, 2, 0, 2)).not.toBe(pts);
    expect(appendPoint([], 5, 5, 2)).toEqual([5, 5]);
  });

  it("thins a dense stroke and keeps both ends", () => {
    // 101 points 0.5 px apart along a line.
    const dense = Array.from({ length: 101 }, (_, i) => [i * 0.5, 10]).flat();
    const thin = thinPoints(dense, 2);
    expect(thin.slice(0, 2)).toEqual([0, 10]);
    expect(thin.slice(-2)).toEqual([50, 10]);
    expect(thin.length / 2).toBeLessThanOrEqual(26);
    for (let i = 2; i < thin.length; i += 2) expect(Math.hypot(thin[i] - thin[i - 2], thin[i + 1] - thin[i - 1])).toBeGreaterThanOrEqual(2);
  });

  it("leaves short strokes alone", () => {
    expect(thinPoints([0, 0], 2)).toEqual([0, 0]);
    expect(thinPoints([0, 0, 0.1, 0], 2)).toEqual([0, 0, 0.1, 0]);
  });

  it("measures length and bounds", () => {
    expect(strokeLength([0, 0, 3, 4, 3, 10])).toBe(11);
    expect(strokeLength([5, 5])).toBe(0);
    expect(pointsBounds([10, 20, 4, 30, 8, 25])).toEqual({ x: 4, y: 20, w: 6, h: 10 });
    expect(bounds(pen([10, 20, 4, 30]))).toEqual({ x: 4, y: 20, w: 6, h: 10 });
    expect(pointsBounds([])).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });

  it("moves every point with translate", () => {
    expect((translate(pen([1, 2, 3, 4]), 10, -1) as { points: number[] }).points).toEqual([11, 1, 13, 3]);
  });

  it("scales and moves points like the transformer scales the node", () => {
    expect(transformPoints([0, 0, 10, 20], 2, 0.5, 5, 6)).toEqual([5, 6, 25, 16]);
    expect(transformPoints([3, 4], 1, 1, 0, 0)).toEqual([3, 4]);
  });

  it("draws a round, smoothed line; the highlighter is translucent", () => {
    const n = buildNode(pen([0, 0, 10, 10, 20, 0]), null) as Konva.Line;
    expect(n).toBeInstanceOf(Konva.Line);
    expect(n.points()).toEqual([0, 0, 10, 10, 20, 0]);
    expect(n.stroke()).toBe("#ff3b30");
    expect(n.strokeWidth()).toBe(4);
    expect(n.tension()).toBeGreaterThan(0);
    expect(n.lineCap()).toBe("round");
    expect(n.opacity()).toBe(1);
    expect(n.hitStrokeWidth()).toBeGreaterThanOrEqual(16);
    expect(n.name()).toBe("annotation");
    const h = buildNode(pen([0, 0, 10, 10], true), null) as Konva.Line;
    expect(h.opacity()).toBe(HIGHLIGHTER_OPACITY);
    expect(h.opacity()).toBeLessThan(1);
  });

  it("draws a single point as a dot", () => {
    expect((buildNode(pen([5, 5]), null) as Konva.Line).points()).toEqual([5, 5, 5, 5]);
  });

  it("applies pen colour and width to pen strokes, highlighter style to highlighter strokes", () => {
    expect(applyStyle(pen([0, 0]), { penColor: "#0a84ff", penWidth: 6 }, 2)).toMatchObject({ color: "#0a84ff", width: 12, highlighter: false });
    // The other mode's fields leave the stroke alone.
    expect(applyStyle(pen([0, 0]), { highlighterColor: "#ffcc00", highlighterWidth: 30 }, 1)).toMatchObject({ color: "#ff3b30", width: 4 });
    expect(applyStyle(pen([0, 0], true), { highlighterColor: "#34c759" }, 1)).toMatchObject({ color: "#34c759", highlighter: true });
  });

  it("switches a stroke between pen and highlighter with that mode's style", () => {
    const hl = applyStyle(pen([0, 0, 1, 1]), { penMode: "highlighter", highlighterColor: "#ffcc00", highlighterWidth: 20 }, 1);
    expect(hl).toMatchObject({ highlighter: true, color: "#ffcc00", width: 20, points: [0, 0, 1, 1] });
    expect(applyStyle(hl, { penMode: "pen", penColor: "#111111", penWidth: 3 }, 1)).toMatchObject({ highlighter: false, color: "#111111", width: 3 });
  });

  it("is left alone by other tools' styles, and others by pen styles", () => {
    const p = pen([0, 0]);
    expect(applyStyle(p, { arrowColor: "#000", shapeWidth: 9 }, 1)).toEqual(p);
    expect(applyStyle(rect("r"), { penColor: "#000", penWidth: 9, penMode: "highlighter" }, 1)).toEqual(rect("r"));
  });

  it("is saved and restored as plain JSON with the history entry", () => {
    const list = [pen([1.5, 2, 3, 4], true)];
    expect(JSON.parse(JSON.stringify({ annotations: list })).annotations).toEqual(list);
  });

  it("is drawn by populate with the others", () => {
    const L = { width: 100, height: 100, image: { x: 10, y: 10, w: 80, h: 80 } } as unknown as Layout;
    // A group stands in for the layer, as in the populate tests above (no canvas in node).
    const g = populate(new Konva.Group() as unknown as Konva.Layer, [rect("r"), pen([0, 0, 5, 5])], L, null);
    expect(g.find(".annotation").map((n) => n.id())).toEqual(["r", "p"]);
    expect(g.getChildren()[1]).toBeInstanceOf(Konva.Line);
  });
});
