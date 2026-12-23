import { describe, expect, it } from "vitest";
import { MIN_OPACITY, opacityForDigit, PIN_MIN_SIDE, scrollResize, stepOpacity } from "./pin";

const screen = { w: 1920, h: 1080 };

describe("scrollResize", () => {
  it("grows on scroll up and shrinks on scroll down, keeping the ratio", () => {
    const up = scrollResize(400, 250, -100, 1.6, screen);
    const down = scrollResize(400, 250, 100, 1.6, screen);
    expect(up.w).toBeGreaterThan(400);
    expect(down.w).toBeLessThan(400);
    for (const s of [up, down]) expect(s.w / s.h).toBeCloseTo(1.6, 1);
  });

  it("keeps the image's own ratio, not the window's", () => {
    // The window was squeezed to 400×300 by its minimum size; the image is 2:1.
    const s = scrollResize(400, 300, -50, 2, screen);
    expect(s.w / s.h).toBeCloseTo(2, 1);
  });

  it("stops at the minimum size", () => {
    expect(scrollResize(60, 40, 5000, 1.5, screen)).toEqual({ w: 72, h: PIN_MIN_SIDE });
    expect(scrollResize(50, 100, 5000, 0.5, screen)).toEqual({ w: PIN_MIN_SIDE, h: 96 });
  });

  it("stops at the screen", () => {
    let s = { w: 800, h: 500 };
    for (let i = 0; i < 50; i++) s = scrollResize(s.w, s.h, -200, 1.6, screen);
    expect(s.w).toBeLessThanOrEqual(1728);
    expect(s.h).toBeLessThanOrEqual(1080);
  });

  it("caps a huge wheel jump", () => {
    expect(scrollResize(400, 250, -99999, 1.6, screen)).toEqual(scrollResize(400, 250, -200, 1.6, screen));
  });
});

describe("opacity", () => {
  it("steps by 10% between 20% and 100%", () => {
    expect(stepOpacity(1, -1)).toBe(0.9);
    expect(stepOpacity(0.9, 1)).toBe(1);
    expect(stepOpacity(1, 1)).toBe(1);
    expect(stepOpacity(0.2, -1)).toBe(MIN_OPACITY);
    expect(stepOpacity(0.25, -1)).toBe(0.2);
  });

  it("maps digit keys to tenths, 0 to full", () => {
    expect(opacityForDigit(5)).toBe(0.5);
    expect(opacityForDigit(0)).toBe(1);
    expect(opacityForDigit(1)).toBe(MIN_OPACITY);
  });
});
