import { invoke } from "@tauri-apps/api/core";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Maximize2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { opacityForDigit, scrollResize, stepOpacity } from "../lib/pin";

interface PinInfo { width: number; height: number }

/**
 * A pinned result in its own small always-on-top window: drag to move, scroll or pinch to
 * resize, - / + or 1–9, 0 for opacity, Esc or the button to close, double-click to edit.
 */
export default function Pin() {
  const t = useT();
  const label = new URLSearchParams(location.search).get("label") ?? getCurrentWindow().label;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [info, setInfo] = useState<PinInfo | null>(null);
  const [opacity, setOpacity] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const size = useRef({ w: window.innerWidth, h: window.innerHeight });

  useEffect(() => {
    document.documentElement.classList.add("pin-view");
    (async () => {
      const i = await invoke<PinInfo>("pin_info", { label });
      const buf = await invoke<ArrayBuffer>("pin_pixels", { label });
      const c = canvasRef.current!;
      c.width = i.width;
      c.height = i.height;
      c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(buf), i.width, i.height), 0, 0);
      setInfo(i);
      await getCurrentWindow().show();
    })().catch((e) => setError(String(e)));
  }, [label]);

  const close = () => invoke("pin_close", { label }).catch((e) => setError(String(e)));
  const edit = () => invoke("pin_open_in_editor", { label }).catch((e) => setError(String(e)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      else if (e.key === "-" || e.key === "_") setOpacity((o) => stepOpacity(o, -1));
      else if (e.key === "=" || e.key === "+") setOpacity((o) => stepOpacity(o, 1));
      else if (/^[0-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey) setOpacity(opacityForDigit(+e.key));
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Scroll (or pinch) resizes the window around the image's ratio.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!info) return;
      e.preventDefault();
      const next = scrollResize(size.current.w, size.current.h, e.deltaY, info.width / info.height, {
        w: window.screen.availWidth, h: window.screen.availHeight,
      });
      size.current = next;
      getCurrentWindow().setSize(new LogicalSize(next.w, next.h)).catch((err) => setError(String(err)));
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    const onResize = () => { size.current = { w: window.innerWidth, h: window.innerHeight }; };
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("wheel", onWheel); window.removeEventListener("resize", onResize); };
  }, [info]);

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    // A double-click opens the editor; let its second press through without starting a drag.
    if (e.detail > 1) return;
    getCurrentWindow().startDragging().catch(() => {});
  };

  return (
    <div
      className="pin" style={{ opacity }} onMouseDown={onMouseDown} onDoubleClick={edit}
      role="img" aria-label={t.pin.title} title={t.pin.hint}
    >
      <canvas ref={canvasRef} />
      <div className="pin-controls">
        <span className="pin-opacity" aria-live="polite">{Math.round(opacity * 100)}%</span>
        <button onClick={edit} title={t.pin.edit} aria-label={t.pin.edit}><Maximize2 size={13} /></button>
        <button onClick={close} title={t.pin.close} aria-label={t.pin.close}><X size={13} /></button>
      </div>
      {error && <div className="pin-error">{error}</div>}
    </div>
  );
}
