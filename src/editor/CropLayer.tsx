import { useRef } from "react";
import type { Box, Layout } from "../lib/beautify";
import { CROP_HANDLES, CropHandle, cropFromDrag, moveCrop, resizeCrop } from "../lib/crop";

interface Props {
  /** Layout of the whole screenshot (the preview shows it uncropped while cropping). */
  layout: Layout;
  fit: number;
  imageW: number;
  imageH: number;
  /** The crop being edited, in image pixels. */
  crop: Box;
  onChange: (crop: Box) => void;
  label: string;
}

/**
 * Crop rectangle over the whole screenshot: drag a handle or an edge to resize, drag inside to
 * move, drag outside to draw a new one. Enter applies and Esc cancels (handled by the editor).
 */
export default function CropLayer({ layout, fit, imageW, imageH, crop, onChange, label }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const cropRef = useRef(crop);
  cropRef.current = crop;

  const begin = (e: React.MouseEvent, handle: CropHandle | "move" | "new") => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const r = ref.current!.getBoundingClientRect();
    const toImage = (cx: number, cy: number) => ({ x: (cx - r.left) / fit - layout.image.x, y: (cy - r.top) / fit - layout.image.y });
    const start = toImage(e.clientX, e.clientY);
    const base = cropRef.current;
    const move = (m: MouseEvent) => {
      const p = toImage(m.clientX, m.clientY);
      const dx = p.x - start.x, dy = p.y - start.y;
      if (handle === "new") {
        if (Math.abs(dx) * fit < 3 && Math.abs(dy) * fit < 3) return;
        onChange(cropFromDrag(start.x, start.y, p.x, p.y, imageW, imageH));
      } else if (handle === "move") onChange(moveCrop(base, dx, dy, imageW, imageH));
      else onChange(resizeCrop(base, handle, dx, dy, imageW, imageH));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const img = { left: layout.image.x * fit, top: layout.image.y * fit, width: layout.image.w * fit, height: layout.image.h * fit };
  const box = { left: crop.x * fit, top: crop.y * fit, width: crop.w * fit, height: crop.h * fit };
  return (
    <div ref={ref} className="crop-layer" onMouseDown={(e) => begin(e, "new")}>
      {/* The shade is clipped to the screenshot; the frame and its handles are not, so edge handles stay whole. */}
      <div className="crop-image" style={{ ...img, borderRadius: Math.max(0, layout.radius - layout.insetPx) * fit }}>
        <div className="crop-shade" style={box} />
      </div>
      <div className="crop-image unclipped" style={img}>
        <div className="crop-box" style={box} onMouseDown={(e) => begin(e, "move")} data-testid="crop-box">
          <span className="crop-size">{label}</span>
          {CROP_HANDLES.map((h) => (
            <span key={h} className={`crop-handle ${h}`} data-handle={h} onMouseDown={(e) => begin(e, h)} />
          ))}
        </div>
      </div>
    </div>
  );
}
