import { newId, RedactAnn, RedactMode } from "./annotations";
import type { Box } from "./beautify";
import type { SensitiveHit } from "./ipc";
import { hitsToRects } from "./ocrText";

/** An area auto redact found (or the person added) waiting to be checked before it is covered. */
export interface ReviewRegion {
  id: string;
  /** Crop coordinates, already padded. */
  box: Box;
  category: SensitiveHit["category"] | "manual";
  /** False when the person marked it as a false hit. */
  on: boolean;
}

export function reviewRegions(hits: SensitiveHit[], crop: Box, pad: number): ReviewRegion[] {
  const rects = hitsToRects(hits, crop, pad);
  return hits.map((h, i) => ({ id: `hit-${i}`, box: rects[i], category: h.category, on: true }));
}

/** The redactions to add for the areas that are still on. */
export function applyReview(regions: ReviewRegion[], mode: RedactMode, color: string): RedactAnn[] {
  return regions.filter((g) => g.on).map((g) => ({ id: newId(), kind: "redact", ...g.box, mode, color }));
}
