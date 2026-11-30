import { useRef, useState } from "react";
import type { Box, Layout } from "../lib/beautify";
import { intersects } from "../lib/ocrText";
import type { ReviewRegion } from "../lib/redactReview";

interface Props {
  layout: Layout;
  fit: number;
  regions: ReviewRegion[];
  labels: Record<ReviewRegion["category"], string>;
  onChange: (regions: ReviewRegion[]) => void;
}

/**
 * The areas auto redact found, shown over the preview before anything is covered.
 * Click an area to skip it (or take it back), drag over the image to add one OCR missed.
 */
export default function RedactReviewLayer({ layout, fit, regions, labels, onChange }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [band, setBand] = useState<Box | null>(null);
  const toScreen = (b: Box) => ({
    left: (layout.image.x + b.x) * fit, top: (layout.image.y + b.y) * fit, width: b.w * fit, height: b.h * fit,
  });

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const r = ref.current!.getBoundingClientRect();
    const toImage = (cx: number, cy: number) => ({ x: (cx - r.left) / fit - layout.image.x, y: (cy - r.top) / fit - layout.image.y });
    const start = toImage(e.clientX, e.clientY);
    let last: Box | null = null;
    const move = (m: MouseEvent) => {
      const p = toImage(m.clientX, m.clientY);
      const b = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
      if (!last && b.w <= 3 / fit && b.h <= 3 / fit) return;
      last = b;
      setBand(b);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setBand(null);
      if (last) {
        onChange([...regions, { id: `manual-${Date.now()}-${regions.length}`, box: last, category: "manual", on: true }]);
        return;
      }
      // The topmost area under the click, so a small one drawn over a big one can still be toggled.
      const point = { x: start.x, y: start.y, w: 0.01, h: 0.01 };
      const hit = [...regions].reverse().find((g) => intersects(g.box, point));
      if (hit) onChange(regions.map((g) => (g.id === hit.id ? { ...g, on: !g.on } : g)));
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div ref={ref} className="redact-review-layer" onMouseDown={onMouseDown}>
      {regions.map((g) => (
        <div key={g.id} className={`review-region${g.on ? "" : " off"}`} style={toScreen(g.box)} title={labels[g.category]}>
          <span className="review-label">{labels[g.category]}</span>
        </div>
      ))}
      {band && <div className="review-region band" style={toScreen(band)} />}
    </div>
  );
}
