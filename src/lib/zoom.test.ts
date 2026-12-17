import { describe, expect, it } from "vitest";
import {
  anchoredScroll, clampZoom, MAX_CANVAS_PIXELS, MAX_CANVAS_SIDE, MAX_ZOOM, maxZoomFor, MIN_ZOOM, stepZoom, wheelZoom, ZOOM_STEPS,
  zoomPercent,
} from "./zoom";

describe("maxZoomFor", () => {
  it("allows the full range for small layouts", () => {
    expect(maxZoomFor(400, 300, 1)).toBe(MAX_ZOOM);
  });

  it("keeps the canvas within the browser's side limit", () => {
    for (const dpr of [1, 1.5, 2]) {
      const z = maxZoomFor(3000, 1000, dpr);
      expect(3000 * z * dpr).toBeLessThanOrEqual(MAX_CANVAS_SIDE + 1e-6);
    }
  });

  it("keeps the canvas within the pixel budget", () => {
    const z = maxZoomFor(2560, 1600, 2);
    expect(2560 * 1600 * (z * 2) ** 2).toBeLessThanOrEqual(MAX_CANVAS_PIXELS * 1.0001);
    expect(z).toBeLessThan(MAX_ZOOM);
  });

  it("a 4K screenshot on a HiDPI display can still go a little past 100%", () => {
    expect(maxZoomFor(4224, 2496, 2)).toBeGreaterThan(1);
  });

  it("treats a missing device pixel ratio as 1", () => {
    expect(maxZoomFor(3000, 1000, 0)).toBe(maxZoomFor(3000, 1000, 1));
  });
});

describe("clampZoom", () => {
  it("stays between the lower of fit and 10%, and the maximum", () => {
    expect(clampZoom(20, 0.5, 4)).toBe(4);
    expect(clampZoom(0.01, 0.5, 4)).toBe(MIN_ZOOM);
    expect(clampZoom(0.01, 0.05, 4)).toBe(0.05);
    expect(clampZoom(1.5, 0.5, 4)).toBe(1.5);
  });

  it("falls back to fit for nonsense", () => {
    expect(clampZoom(Number.NaN, 0.6, 4)).toBe(0.6);
  });
});

describe("stepZoom", () => {
  it("walks through the steps, with fit as a stop", () => {
    expect(stepZoom(0.8, 1, 0.8)).toBe(1);
    expect(stepZoom(1, 1, 0.8)).toBe(1.25);
    expect(stepZoom(1.5, 1, 0.8)).toBe(2);
    expect(stepZoom(1, -1, 0.8)).toBe(0.8);
    expect(stepZoom(0.8, -1, 0.8)).toBe(0.75);
  });

  it("stops at the ends", () => {
    expect(stepZoom(8, 1, 0.5)).toBe(8);
    expect(stepZoom(0.1, -1, 0.5)).toBe(0.1);
  });

  it("reaches 200% from fit in a few presses", () => {
    let z = 0.79;
    const seen = [];
    while (z < 2) seen.push((z = stepZoom(z, 1, 0.79)));
    expect(seen).toEqual([1, 1.25, 1.5, 2]);
    expect(ZOOM_STEPS).toContain(2);
  });
});

describe("wheelZoom", () => {
  it("zooms in on wheel up and out on wheel down by the same factor", () => {
    const up = wheelZoom(1, -100), down = wheelZoom(1, 100);
    expect(up).toBeGreaterThan(1);
    expect(down).toBeLessThan(1);
    expect(up * down).toBeCloseTo(1);
  });

  it("caps a huge wheel jump", () => {
    expect(wheelZoom(1, -100000)).toBe(wheelZoom(1, -200));
  });
});

describe("anchoredScroll", () => {
  it("keeps the layout point under the pointer", () => {
    // Layout x 500 is under the pointer at 300 px into the viewport; content starts at 32 px.
    for (const zoom of [0.5, 1, 2, 3.7]) {
      const scroll = anchoredScroll(300, 32, 500, zoom);
      expect(32 + 500 * zoom - scroll).toBeCloseTo(300);
    }
  });
});

it("formats the zoom as a percentage", () => {
  expect(zoomPercent(1)).toBe("100%");
  expect(zoomPercent(0.666)).toBe("67%");
  expect(zoomPercent(2)).toBe("200%");
});
