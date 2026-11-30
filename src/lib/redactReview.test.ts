import { describe, expect, it } from "vitest";
import type { SensitiveHit } from "./ipc";
import { applyReview, reviewRegions } from "./redactReview";

const hits: SensitiveHit[] = [
  { category: "api-key", x: 110, y: 50, w: 200, h: 20 },
  { category: "email", x: 110, y: 90, w: 120, h: 20 },
];
const crop = { x: 10, y: 0, w: 500, h: 300 };

describe("auto redact review", () => {
  it("turns each hit into a padded area in crop coordinates, all on", () => {
    const r = reviewRegions(hits, crop, 2);
    expect(r.map((g) => g.category)).toEqual(["api-key", "email"]);
    expect(r.every((g) => g.on)).toBe(true);
    expect(r[0].box).toEqual({ x: 98, y: 48, w: 204, h: 24 });
    expect(new Set(r.map((g) => g.id)).size).toBe(2);
  });

  it("covers only the areas left on, with the auto redact mode", () => {
    const r = reviewRegions(hits, crop, 2);
    r[1].on = false;
    r.push({ id: "m", box: { x: 0, y: 0, w: 5, h: 5 }, category: "manual", on: true });
    const added = applyReview(r, "solid", "#111111");
    expect(added).toHaveLength(2);
    expect(added.every((a) => a.kind === "redact" && a.mode === "solid" && a.color === "#111111")).toBe(true);
    expect(added.map((a) => [a.x, a.y, a.w, a.h])).toEqual([[98, 48, 204, 24], [0, 0, 5, 5]]);
  });

  it("covers nothing when every area was skipped", () => {
    const r = reviewRegions(hits, crop, 2).map((g) => ({ ...g, on: false }));
    expect(applyReview(r, "solid", "#000")).toEqual([]);
  });
});
