import { describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_LIMIT, HISTORY_LIMITS, historyLimitOptions } from "./historyLimit";

describe("historyLimitOptions", () => {
  it("offers the standard choices, smallest first, with 200 the default", () => {
    expect(historyLimitOptions(200)).toEqual([20, 50, 100, 200, 500]);
    expect(DEFAULT_HISTORY_LIMIT).toBe(200);
    expect(HISTORY_LIMITS).toContain(DEFAULT_HISTORY_LIMIT);
  });

  it("keeps a value set by hand selectable, in order", () => {
    expect(historyLimitOptions(75)).toEqual([20, 50, 75, 100, 200, 500]);
    expect(historyLimitOptions(1000)).toEqual([20, 50, 100, 200, 500, 1000]);
    expect(historyLimitOptions(1)).toEqual([1, 20, 50, 100, 200, 500]);
  });

  it("falls back to the default for missing or invalid values", () => {
    for (const v of [undefined, 0, -5, 2.5, NaN]) expect(historyLimitOptions(v)).toEqual([20, 50, 100, 200, 500]);
  });
});
