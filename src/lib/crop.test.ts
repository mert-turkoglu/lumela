import { describe, expect, it } from "vitest";
import type { Annotation } from "./annotations";
import {
  clampCrop, cropFromDrag, effectiveCrop, MIN_CROP, moveCrop, parseSavedCrop, resizeCrop, sameBox, shiftAnnotations,
} from "./crop";

const W = 1280, H = 800;

describe("clampCrop", () => {
  it("rounds to whole pixels and keeps the box inside the image", () => {
    expect(clampCrop({ x: 10.4, y: 20.6, w: 100.2, h: 50.5 }, W, H)).toEqual({ x: 10, y: 21, w: 101, h: 50 });
    expect(clampCrop({ x: -50, y: -10, w: 200, h: 100 }, W, H)).toEqual({ x: 0, y: 0, w: 150, h: 90 });
    expect(clampCrop({ x: 1200, y: 700, w: 300, h: 300 }, W, H)).toEqual({ x: 1200, y: 700, w: 80, h: 100 });
  });

  it("flips a box with a negative size", () => {
    expect(clampCrop({ x: 100, y: 100, w: -40, h: -20 }, W, H)).toEqual({ x: 60, y: 80, w: 40, h: 20 });
  });

  it("never goes below the minimum size", () => {
    expect(clampCrop({ x: 10, y: 10, w: 1, h: 0 }, W, H)).toEqual({ x: 10, y: 10, w: MIN_CROP, h: MIN_CROP });
    expect(clampCrop({ x: W, y: H, w: 0, h: 0 }, W, H)).toEqual({ x: W - MIN_CROP, y: H - MIN_CROP, w: MIN_CROP, h: MIN_CROP });
  });

  it("copes with images smaller than the minimum", () => {
    expect(clampCrop({ x: 0, y: 0, w: 1, h: 1 }, 4, 3)).toEqual({ x: 0, y: 0, w: 4, h: 3 });
  });
});

describe("cropFromDrag", () => {
  it("works in any direction", () => {
    expect(cropFromDrag(300, 200, 100, 50, W, H)).toEqual({ x: 100, y: 50, w: 200, h: 150 });
    expect(cropFromDrag(100, 50, 300, 200, W, H)).toEqual({ x: 100, y: 50, w: 200, h: 150 });
  });

  it("stops at the image edge", () => {
    expect(cropFromDrag(1200, 700, 1500, 900, W, H)).toEqual({ x: 1200, y: 700, w: 80, h: 100 });
  });
});

describe("moveCrop", () => {
  const b = { x: 100, y: 100, w: 200, h: 100 };
  it("moves the box and keeps its size", () => {
    expect(moveCrop(b, 30, -20, W, H)).toEqual({ x: 130, y: 80, w: 200, h: 100 });
  });
  it("stops at every edge", () => {
    expect(moveCrop(b, -500, -500, W, H)).toEqual({ x: 0, y: 0, w: 200, h: 100 });
    expect(moveCrop(b, 5000, 5000, W, H)).toEqual({ x: W - 200, y: H - 100, w: 200, h: 100 });
  });
});

describe("resizeCrop", () => {
  const b = { x: 100, y: 100, w: 200, h: 100 };
  it("moves only the dragged edges", () => {
    expect(resizeCrop(b, "e", 50, 999, W, H)).toEqual({ x: 100, y: 100, w: 250, h: 100 });
    expect(resizeCrop(b, "w", -50, 999, W, H)).toEqual({ x: 50, y: 100, w: 250, h: 100 });
    expect(resizeCrop(b, "n", 999, 30, W, H)).toEqual({ x: 100, y: 130, w: 200, h: 70 });
    expect(resizeCrop(b, "s", 999, 30, W, H)).toEqual({ x: 100, y: 100, w: 200, h: 130 });
    expect(resizeCrop(b, "se", 10, 20, W, H)).toEqual({ x: 100, y: 100, w: 210, h: 120 });
    expect(resizeCrop(b, "nw", 10, 20, W, H)).toEqual({ x: 110, y: 120, w: 190, h: 80 });
    expect(resizeCrop(b, "ne", 10, 20, W, H)).toEqual({ x: 100, y: 120, w: 210, h: 80 });
    expect(resizeCrop(b, "sw", 10, 20, W, H)).toEqual({ x: 110, y: 100, w: 190, h: 120 });
  });

  it("stops an edge short of the opposite one instead of flipping", () => {
    expect(resizeCrop(b, "e", -1000, 0, W, H)).toEqual({ x: 100, y: 100, w: MIN_CROP, h: 100 });
    expect(resizeCrop(b, "n", 0, 1000, W, H)).toEqual({ x: 100, y: 200 - MIN_CROP, w: 200, h: MIN_CROP });
  });

  it("stops at the image edge", () => {
    expect(resizeCrop(b, "nw", -1000, -1000, W, H)).toEqual({ x: 0, y: 0, w: 300, h: 200 });
    expect(resizeCrop(b, "se", 5000, 5000, W, H)).toEqual({ x: 100, y: 100, w: W - 100, h: H - 100 });
  });
});

describe("shiftAnnotations", () => {
  const rect: Annotation = { id: "r", kind: "shape", shape: "rect", x: 50, y: 60, w: 10, h: 10, color: "#f00", width: 2, filled: false };
  const arrow: Annotation = { id: "a", kind: "arrow", x1: 0, y1: 0, x2: 10, y2: 10, cx: 5, cy: 0, style: "curved", color: "#f00", width: 2 };

  it("keeps annotations over the same image pixels", () => {
    const from = { x: 0, y: 0, w: W, h: H }, to = { x: 40, y: 50, w: 200, h: 100 };
    const [r, a] = shiftAnnotations([rect, arrow], from, to);
    // The rectangle was at image (50, 60); relative to the new crop that is (10, 10).
    expect(r).toMatchObject({ x: 10, y: 10, w: 10, h: 10 });
    expect(a).toMatchObject({ x1: -40, y1: -50, x2: -30, y2: -40, cx: -35, cy: -50 });
  });

  it("is undone by shifting back", () => {
    const from = { x: 12, y: 34, w: 100, h: 100 }, to = { x: 100, y: 7, w: 50, h: 50 };
    expect(shiftAnnotations(shiftAnnotations([rect, arrow], from, to), to, from)).toEqual([rect, arrow]);
  });

  it("returns the same list when the origin does not change", () => {
    const list = [rect];
    expect(shiftAnnotations(list, { x: 5, y: 5, w: 10, h: 10 }, { x: 5, y: 5, w: 99, h: 99 })).toBe(list);
  });
});

describe("effective crop and saved crops", () => {
  const auto = { x: 20, y: 10, w: 1200, h: 760 };
  it("uses the person's crop over the automatic one", () => {
    expect(effectiveCrop(null, auto, W, H)).toBe(auto);
    expect(effectiveCrop({ x: 5, y: 5, w: 100, h: 100 }, auto, W, H)).toEqual({ x: 5, y: 5, w: 100, h: 100 });
  });

  it("clamps a crop that no longer fits", () => {
    expect(effectiveCrop({ x: 1000, y: 0, w: 1000, h: 100 }, auto, W, H)).toEqual({ x: 1000, y: 0, w: 280, h: 100 });
  });

  it("reads saved crops and ignores anything else", () => {
    expect(parseSavedCrop({ x: 1, y: 2, w: 3, h: 4 })).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    for (const v of [undefined, null, "x", { x: 1, y: 2, w: 0, h: 4 }, { x: "1", y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3 }]) {
      expect(parseSavedCrop(v)).toBeNull();
    }
  });

  it("compares boxes", () => {
    expect(sameBox({ x: 1, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 4 })).toBe(true);
    expect(sameBox({ x: 1, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 5 })).toBe(false);
    expect(sameBox(null, null)).toBe(false);
  });
});
