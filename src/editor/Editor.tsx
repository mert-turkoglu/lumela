import { AppWindow, ClipboardPaste, Copy, FolderOpen, GripVertical, History, Monitor, Pin, Save, SaveAll, Settings, SquareDashed } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { anchoredScroll, clampZoom, maxZoomFor, stepZoom, wheelZoom, zoomPercent } from "../lib/zoom";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Annotation, applyStyle, drawAnnotations, History as UndoHistory, historyReducer, RenderContext, renumberSteps, reorder,
  TextAnn,
} from "../lib/annotations";
import { autoGradient, Background, Box, computeLayout, DEFAULT_SETTINGS, dominantEdgeColor, Layout, trimBounds, unit } from "../lib/beautify";
import { effectiveCrop, parseSavedCrop, sameBox, shiftAnnotations } from "../lib/crop";
import CropLayer from "./CropLayer";
import {
  copyCanvas, copyText, currentInfo, currentPixels, detectSensitive, ImageInfo, loadClipboardImage, loadImageFile, ocrCurrent,
  OcrResult, pinCanvas, readImageFile, saveCanvas, startCapture,
} from "../lib/ipc";
import { selectedText, wordsInCrop } from "../lib/ocrText";
import { applyReview, ReviewRegion, reviewRegions } from "../lib/redactReview";
import RedactReviewLayer from "./RedactReviewLayer";
import { historyGetState, historyPutState, openSettings, screenPermission } from "../lib/ipc";
import PermissionDialog from "./PermissionDialog";
import { playShutter } from "../lib/sound";
import HistoryDrawer from "./HistoryDrawer";
import { getT, useT } from "../i18n";
import TextSelectLayer from "./TextSelectLayer";

/** Editor state kept with each history entry. */
interface SavedState { beautify?: import("../lib/beautify").BeautifySettings; annotations?: Annotation[]; crop?: Box | null }
/** What undo and redo step through: the annotations and the crop, which they are placed relative to. */
interface Doc { annotations: Annotation[]; crop: Box | null }
const emptyDoc: UndoHistory<Doc> = { past: [], present: { annotations: [], crop: null }, future: [] };
import { BackgroundImage, render, Source, Watermark } from "../lib/render";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { tempDir, join } from "@tauri-apps/api/path";
import { canSelfUpdate, checkForUpdate, installUpdate, oncePerVersion, UPDATE_CHECK_INTERVAL_MS } from "../lib/updates";
import { useStore } from "../lib/store";
import { extFor, resolveSavePath, saveFilters } from "../lib/exportFormat";
import AnnotationLayer, { Tool } from "./AnnotationLayer";
import Panel from "./Panel";
import TextEditor from "./TextEditor";
import ToolBar from "./ToolBar";

/** Decodes the picture of an image background, keeping the last one cached. */
function useBackgroundImage(bg: Background, onError: (msg: string) => void): BackgroundImage | null {
  const path = bg.kind === "image" ? bg.path : null;
  const [loaded, setLoaded] = useState<{ path: string; img: BackgroundImage } | null>(null);
  useEffect(() => {
    if (!path || loaded?.path === path) return;
    let cancelled = false;
    readImageFile(path)
      .then((img) => !cancelled && setLoaded({ path, img }))
      .catch((e) => !cancelled && onError(String(e)));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  return path && loaded?.path === path ? loaded.img : null;
}

interface Loaded {
  info: ImageInfo;
  canvas: HTMLCanvasElement;
  edge: [number, number, number];
  trimmed: Source["crop"];
}

const IMAGE_FILTERS = () => [{ name: getT().common.imageFiles, extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }];

export default function Editor() {
  const { beautify, prefs, tools } = useStore();
  const t = useT();
  const [img, setImg] = useState<Loaded | null>(null);
  const [toast, setToast] = useState<{ text: string; error?: boolean; action?: { label: string; run: () => void } } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const [stageSize, setStageSize] = useState({ w: 800, h: 600 });

  const notify = useCallback((text: string, error = false) => {
    setToast({ text, error });
    window.setTimeout(() => setToast((t) => (t?.text === text ? null : t)), 2600);
  }, []);

  const loadCurrent = useCallback(async (info: ImageInfo) => {
    const canvas = await currentPixels(info.width, info.height);
    const data = canvas.getContext("2d")!.getImageData(0, 0, info.width, info.height).data;
    const edge = dominantEdgeColor(data, info.width, info.height);
    const trimmed = trimBounds(data, info.width, info.height, edge);

    // Reopened from history: bring back its settings and annotations.
    let saved: SavedState | null = null;
    if (info.historyId && info.source === "history") {
      saved = await historyGetState(info.historyId).then((s) => (s ? (JSON.parse(s) as SavedState) : null)).catch(() => null);
      // Entries saved by older versions lack newer fields (e.g. `frame`), so fill in the defaults.
      if (saved?.beautify) useStore.setState({ beautify: { ...DEFAULT_SETTINGS, ...saved.beautify }, activePresetId: null });
    }
    setImg({ info, canvas, edge, trimmed });
    setZoom(null);
    dispatch({ type: "reset", next: { annotations: saved?.annotations ?? [], crop: parseSavedCrop(saved?.crop) } });
    setSelected([]);
    setEditing(null);
    setCropDraft(null);
    if (useStore.getState().prefs.sounds && ["area", "window", "fullscreen"].includes(info.source)) playShutter();
  }, []);

  const [history, dispatch] = useReducer(historyReducer<Doc>, emptyDoc);
  const annotations = history.present.annotations;
  const userCrop = history.present.crop;
  const docRef = useRef(history.present);
  docRef.current = history.present;
  const [tool, setTool] = useState<Tool>("select");
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ id: string; isNew: boolean } | null>(null);
  /** The crop being edited while the crop tool is on (image pixels), null otherwise. */
  const [cropDraft, setCropDraft] = useState<Box | null>(null);
  const commit = useCallback((next: Annotation[]) => dispatch({ type: "commit", next: { ...docRef.current, annotations: next } }), []);
  const replace = (next: Annotation[]) => dispatch({ type: "replace", next: { ...docRef.current, annotations: next } });
  // Keep the history entry's editor state up to date (debounced).
  const historyId = img?.info.historyId ?? null;
  useEffect(() => {
    if (!historyId) return;
    const t = window.setTimeout(() => {
      const state: SavedState = { beautify, annotations, crop: userCrop };
      historyPutState(historyId, JSON.stringify(state)).catch(() => {});
    }, 800);
    return () => window.clearTimeout(t);
  }, [historyId, beautify, annotations, userCrop]);

  const [showHistory, setShowHistory] = useState(false);
  const [showPermission, setShowPermission] = useState(false);

  // Look for an update at launch and every few hours after (the app lives in the tray),
  // silently when there is none or offline, and tell about each version only once.
  useEffect(() => {
    if (import.meta.env.DEV) return;
    const isNew = oncePerVersion();
    const look = async () => {
      const s = await checkForUpdate();
      if (s.kind !== "available" || !isNew(s.update.version)) return;
      const self = await canSelfUpdate();
      const t = getT().toast;
      setToast({
        text: t.updateReady(s.update.version),
        action: {
          label: self ? t.updateInstall : t.updateDownload,
          run: () => {
            if (self) setToast({ text: t.updateDownloading });
            installUpdate(s.update).catch((e) => notify(String(e), true));
          },
        },
      });
    };
    look();
    const timer = window.setInterval(look, UPDATE_CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    screenPermission().then((s) => s === "denied" && setShowPermission(true)).catch(() => {});
  }, []);

  // Test hook for the browser smoke test (dev builds only).
  if (import.meta.env.DEV) (window as unknown as { __scs: unknown }).__scs = { annotations, history, selected, tool, crop: userCrop, cropDraft };

  // ------------------------------------------------------------ events
  useEffect(() => {
    currentInfo().then((i) => i && loadCurrent(i));
    const unsub = [
      listen<ImageInfo>("image-loaded", (e) => loadCurrent(e.payload)),
      listen<string>("app-error", (e) => notify(e.payload, true)),
      listen("menu-open-file", () => openFile()),
      listen("menu-history", () => setShowHistory(true)),
      listen("permission-needed", () => setShowPermission(true)),
      getCurrentWebview().onDragDropEvent((e) => {
        if (e.payload.type === "over" || e.payload.type === "enter") setDragOver(true);
        else if (e.payload.type === "leave") setDragOver(false);
        else if (e.payload.type === "drop") {
          setDragOver(false);
          const p = e.payload.paths[0];
          if (p) loadImageFile(p).catch((err) => notify(String(err), true));
        }
      }),
    ];
    return () => unsub.forEach((u) => u.then((f) => f()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setStageSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ------------------------------------------------------------ render
  /** The crop auto-balance would use (the whole screenshot when it is off). */
  const autoCrop: Box | null = useMemo(() => {
    if (!img) return null;
    const full = { x: 0, y: 0, w: img.info.width, h: img.info.height };
    // With no background the screenshot is exported as captured, so auto-balance does not trim it.
    return beautify.autoBalance && beautify.frame ? img.trimmed : full;
  }, [img, beautify.autoBalance, beautify.frame]);
  const source: Source | null = useMemo(() => {
    if (!img || !autoCrop) return null;
    return {
      canvas: img.canvas,
      // A crop of the person's own replaces auto-balance while it is set.
      crop: effectiveCrop(userCrop, autoCrop, img.info.width, img.info.height),
      edge: img.edge,
      minRadius: img.info.source === "window" ? 10 : 0,
    };
  }, [img, autoCrop, userCrop]);
  // While cropping, the preview shows the whole screenshot with the annotations where they are on it.
  const cropping = cropDraft !== null && !!img && !!source;
  const shown: Source | null = useMemo(
    () => (cropping ? { ...source!, crop: { x: 0, y: 0, w: img!.info.width, h: img!.info.height } } : source),
    [cropping, source, img],
  );
  const shownAnnotations = useMemo(
    () => (cropping ? shiftAnnotations(annotations, source!.crop, shown!.crop) : annotations),
    [cropping, annotations, source, shown],
  );

  const background: Background = useMemo(
    () => (!beautify.frame ? { kind: "none" } : beautify.autoBackground && img ? autoGradient(img.edge) : beautify.background),
    [beautify.frame, beautify.autoBackground, beautify.background, img],
  );

  const bgImage = useBackgroundImage(background, (m) => notify(m, true));
  const wm = prefs.watermark;
  const watermark: Watermark | null = useMemo(
    () => (wm.enabled && wm.text.trim() ? { text: wm.text, position: wm.position } : null),
    [wm.enabled, wm.text, wm.position],
  );
  /**
   * `fit` is the scale everything is shown at (layout px → screen px), the zoom when one is set;
   * `fitScale` the scale that fits the window, `maxZoom` the most the canvas can take.
   */
  const [view, setView] = useState<{ layout: Layout; fit: number; fitScale: number; maxZoom: number } | null>(null);
  /** Explicit zoom, or null to fit the window. */
  const [zoom, setZoom] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  /** Layout point to keep under a screen point once the new zoom is laid out. */
  const anchorRef = useRef<{ lx: number; ly: number; px: number; py: number } | null>(null);

  useEffect(() => {
    const c = previewRef.current;
    if (!c || !shown) return;
    const L = computeLayout(shown.crop.w, shown.crop.h, beautify, shown.minRadius);
    const dpr = window.devicePixelRatio || 1;
    const fitScale = Math.max(0.01, Math.min(1, (stageSize.w - 64) / L.width, (stageSize.h - 64) / L.height));
    const maxZoom = maxZoomFor(L.width, L.height, dpr);
    const fit = zoom === null ? fitScale : clampZoom(zoom, fitScale, maxZoom);
    render(c, shown, beautify, background, fit * dpr, bgImage, watermark);
    c.style.width = `${L.width * fit}px`;
    c.style.height = `${L.height * fit}px`;
    setView({ layout: L, fit, fitScale, maxZoom });
  }, [shown, beautify, background, bgImage, watermark, stageSize, zoom]);

  // After a zoom, scroll so the point that was under the cursor (or the centre) still is.
  useLayoutEffect(() => {
    const a = anchorRef.current, el = scrollRef.current, wrap = wrapRef.current;
    if (!a || !el || !wrap || !view) return;
    anchorRef.current = null;
    const sr = el.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
    // Where layout (0, 0) sits in the scrolled content.
    const ox = wr.left - sr.left + el.scrollLeft, oy = wr.top - sr.top + el.scrollTop;
    el.scrollLeft = anchoredScroll(a.px, ox, a.lx, view.fit);
    el.scrollTop = anchoredScroll(a.py, oy, a.ly, view.fit);
  }, [view]);

  /** Zooms to `next` keeping the layout point under `at` (client coordinates; the viewport centre by default). */
  const zoomTo = (next: number | null, at?: { x: number; y: number }) => {
    const el = scrollRef.current, wrap = wrapRef.current;
    if (!view || !el || !wrap) return;
    const sr = el.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
    const cx = at?.x ?? sr.left + sr.width / 2, cy = at?.y ?? sr.top + sr.height / 2;
    anchorRef.current = { lx: (cx - wr.left) / view.fit, ly: (cy - wr.top) / view.fit, px: cx - sr.left, py: cy - sr.top };
    if (next === null) { setZoom(null); return; }
    const z = clampZoom(next, view.fitScale, view.maxZoom);
    // Landing on the fitting scale goes back to fitting, so the preview follows the window again.
    setZoom(Math.abs(z - view.fitScale) < 1e-3 ? null : z);
  };
  const zoomStep = (dir: 1 | -1) => view && zoomTo(stepZoom(view.fit, dir, view.fitScale));
  const zoomed = !!view && view.fit > view.fitScale + 1e-3;

  // Ctrl+wheel (and trackpad pinch, which browsers report as Ctrl+wheel) zooms at the cursor.
  const zoomToRef = useRef(zoomTo);
  zoomToRef.current = zoomTo;
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !viewRef.current) return;
      e.preventDefault();
      zoomToRef.current(wheelZoom(viewRef.current.fit, e.deltaY), { x: e.clientX, y: e.clientY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Pan: hold Space and drag, or drag with the middle button. Captured before the tools see the press.
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  useEffect(() => {
    const typing = (e: KeyboardEvent) => !!(e.target as HTMLElement).closest?.("input, textarea, select");
    const down = (e: KeyboardEvent) => {
      if (e.code !== "Space" || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      setSpaceHeld(true);
    };
    const up = (e: KeyboardEvent) => { if (e.code === "Space") setSpaceHeld(false); };
    const blur = () => setSpaceHeld(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", blur); };
  }, []);
  const startPan = (e: React.PointerEvent) => {
    if (!(e.button === 1 || (e.button === 0 && spaceHeld))) return;
    const el = scrollRef.current;
    if (!el) return;
    // Stops the press reaching the annotation layer, and the browser's middle-click autoscroll.
    e.preventDefault();
    e.stopPropagation();
    setPanning(true);
    const sx = e.clientX, sy = e.clientY, l0 = el.scrollLeft, t0 = el.scrollTop;
    const move = (m: PointerEvent) => { el.scrollLeft = l0 - (m.clientX - sx); el.scrollTop = t0 - (m.clientY - sy); };
    const end = () => {
      setPanning(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  const rc: RenderContext | null = useMemo(() => (source ? { source: source.canvas, crop: source.crop } : null), [source]);
  const shownRc: RenderContext | null = useMemo(() => (shown ? { source: shown.canvas, crop: shown.crop } : null), [shown]);
  const u = source ? unit(source.crop.w, source.crop.h) : 1;

  const renderFull = useCallback(() => {
    const out = document.createElement("canvas");
    const L = render(out, source!, beautify, background, 1, bgImage, watermark);
    drawAnnotations(out, annotations, L, rc!, 1);
    return out;
  }, [source, beautify, background, bgImage, watermark, annotations, rc]);

  // ------------------------------------------------------------ annotation editing
  const selection = useMemo(() => annotations.filter((a) => selected.includes(a.id)), [annotations, selected]);
  const deleteSelection = () => {
    if (!selected.length) return;
    // Removing a step marker closes the gap in the numbering (undo brings the old numbers back).
    commit(renumberSteps(annotations.filter((a) => !selected.includes(a.id))));
    setSelected([]);
  };
  const order = (front: boolean) => selected.length && commit(reorder(annotations, new Set(selected), front));
  const styleSelection = (patch: Parameters<typeof applyStyle>[1]) =>
    commit(annotations.map((a) => (selected.includes(a.id) ? applyStyle(a, patch, u) : a)));
  const chooseTool = (t: Tool) => {
    // The crop tool starts from the crop in effect; leaving it any other way than Apply discards the change.
    if (t === "crop") {
      if (!source || reviewing) return;
      setCropDraft(source.crop);
      setEditing(null);
    } else setCropDraft(null);
    setTool(t);
    if (t !== "select") setSelected([]);
  };
  const applyCrop = () => {
    if (!cropDraft || !source) return;
    if (!sameBox(cropDraft, source.crop)) {
      // Annotations follow the crop so they stay over the same pixels; one undo step for both.
      dispatch({ type: "commit", next: { annotations: shiftAnnotations(annotations, source.crop, cropDraft), crop: cropDraft } });
    }
    setCropDraft(null);
    setTool("select");
  };
  const cancelCrop = () => { setCropDraft(null); setTool("select"); };
  /** Back to the automatic crop (auto-balance or the whole screenshot), as one undo step. */
  const resetCrop = () => {
    if (!source || !autoCrop) return;
    if (userCrop) dispatch({ type: "commit", next: { annotations: shiftAnnotations(annotations, source.crop, autoCrop), crop: null } });
    setCropDraft(null);
    setTool("select");
  };

  const editingAnn = editing ? (annotations.find((a) => a.id === editing.id) as TextAnn | undefined) : undefined;
  const finishText = (text: string, x: number, y: number) => {
    if (!editing) return;
    const next = text
      ? annotations.map((a) => (a.id === editing.id ? { ...a, text, x, y } : a))
      : annotations.filter((a) => a.id !== editing.id);
    // A new text is one undo step together with its creation.
    if (editing.isNew) replace(next);
    else commit(next);
    if (!text) setSelected([]);
    setEditing(null);
  };
  const cancelText = () => {
    if (editing?.isNew) replace(annotations.filter((a) => a.id !== editing.id));
    setEditing(null);
  };

  // ------------------------------------------------------------ OCR: text selection + auto-redact
  const [ocr, setOcr] = useState<{ id: number; result: OcrResult } | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [wordSel, setWordSel] = useState<Set<string>>(new Set());
  const [redactBusy, setRedactBusy] = useState(false);
  // Areas auto redact found, shown for a check before they are covered.
  const [review, setReview] = useState<{ imageId: number; regions: ReviewRegion[] } | null>(null);
  const imageId = img?.info.id;
  const reviewing = review !== null && review.imageId === imageId;
  const ocrFor = ocr && ocr.id === imageId ? ocr.result : null;
  const words = useMemo(() => (ocrFor && source ? wordsInCrop(ocrFor, source.crop) : []), [ocrFor, source]);

  useEffect(() => {
    if (tool !== "ocr" || imageId === undefined || ocrFor || ocrBusy) return;
    setOcrBusy(true);
    ocrCurrent(prefs.ocrLanguage)
      .then((result) => setOcr({ id: imageId, result }))
      .catch((e) => { notify(String(e), true); setTool("select"); })
      .finally(() => setOcrBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, imageId]);
  useEffect(() => setWordSel(new Set()), [imageId]);

  const copyWords = async (all: boolean) => {
    const text = all ? ocrFor!.lines.map((l) => l.text).join("\n") : selectedText(words, wordSel);
    if (!text) return;
    await copyText(text).then(() => notify(all ? t.toast.allTextCopied : t.toast.selectedTextCopied), (e) => notify(String(e), true));
  };

  const autoRedact = async () => {
    if (!source || imageId === undefined || redactBusy || reviewing) return;
    setRedactBusy(true);
    try {
      const hits = await detectSensitive(prefs.autoRedact, prefs.ocrLanguage);
      if (hits.length === 0) {
        notify(t.toast.nothingSensitive);
        return;
      }
      setReview({ imageId, regions: reviewRegions(hits, source.crop, 2 * u) });
      setSelected([]);
      setEditing(null);
      setTool("select");
    } catch (e) {
      notify(String(e), true);
    } finally {
      setRedactBusy(false);
    }
  };

  const applyReviewNow = () => {
    if (!reviewing) return;
    const added = applyReview(review.regions, prefs.autoRedactMode, tools.redactColor);
    setReview(null);
    if (!added.length) return;
    commit([...annotations, ...added]);
    setSelected(added.map((a) => a.id));
    notify(t.toast.redacted(added.length));
  };
  const cancelReview = () => setReview(null);

  // Optionally redact as soon as a new image arrives.
  const autoRedactRef = useRef(autoRedact);
  autoRedactRef.current = autoRedact;
  useEffect(() => {
    if (imageId !== undefined && prefs.autoRedactOnLoad) autoRedactRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageId]);

  // ------------------------------------------------------------ actions
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    // Nothing found by auto redact is covered until the review is applied: don't export it bare.
    if (reviewing) {
      notify(t.review.finishFirst, true);
      return;
    }
    if (cropping) {
      notify(t.crop.finishFirst, true);
      return;
    }
    setBusy(true);
    try { await fn(); } catch (e) { notify(String(e), true); } finally { setBusy(false); }
  };

  const copy = () => source && run(async () => {
    await copyCanvas(renderFull());
    notify(t.toast.copied);
    if (prefs.closeAfterCopy) await getCurrentWindow().hide();
  });

  /** Keeps the result on top of other windows as a reference. */
  const pin = () => source && run(async () => {
    await pinCanvas(renderFull());
    notify(t.toast.pinned);
  });

  // Holding Alt while saving skips PNG compression.
  const altDown = useRef(false);
  useEffect(() => {
    const track = (e: KeyboardEvent) => { altDown.current = e.altKey; };
    const reset = () => { altDown.current = false; };
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", reset);
    return () => { window.removeEventListener("keydown", track); window.removeEventListener("keyup", track); window.removeEventListener("blur", reset); };
  }, []);
  const compress = () => prefs.compressPng && !altDown.current;

  const quickSave = () => source && run(async () => {
    const path = await saveCanvas(renderFull(), {
      dir: prefs.saveDir, template: prefs.fileNameTemplate, format: prefs.format, quality: prefs.quality, compress: compress(),
    });
    notify(t.toast.saved(path));
  });

  /** Drag the rendered image into another app as a file. */
  const dragOut = () => source && run(async () => {
    const full = renderFull();
    const dir = await join(await tempDir(), "lumela-drag");
    const path = await saveCanvas(full, { dir, template: prefs.fileNameTemplate, format: prefs.format, quality: prefs.quality, compress: compress() });
    const icon = document.createElement("canvas");
    const s = 160 / Math.max(full.width, full.height);
    icon.width = Math.round(full.width * s); icon.height = Math.round(full.height * s);
    icon.getContext("2d")!.drawImage(full, 0, 0, icon.width, icon.height);
    const iconPath = await saveCanvas(icon, { path: await join(dir, "drag-icon.png"), format: "png" });
    await startDrag({ item: [path], icon: iconPath });
  });

  const saveAs = () => source && run(async () => {
    const chosen = await save({ filters: saveFilters(prefs.format), defaultPath: `screenshot.${extFor(prefs.format)}` });
    if (!chosen) return;
    const { path, format } = resolveSavePath(chosen, prefs.format);
    await saveCanvas(renderFull(), { path, format, quality: prefs.quality, compress: compress() });
    notify(t.toast.saved(path));
  });

  async function openFile() {
    const p = await open({ multiple: false, filters: IMAGE_FILTERS() });
    if (typeof p === "string") await loadImageFile(p).catch((e) => notify(String(e), true));
  }

  const paste = () => loadClipboardImage().catch((e) => notify(String(e), true));
  const capture = (m: "area" | "window" | "fullscreen") => startCapture(m).catch((e) => notify(String(e), true));

  // Keyboard shortcuts
  const actions = useRef({
    copy: () => {}, quickSave, saveAs, openFile, paste, pin: () => {}, deleteSelection, order, chooseTool, hasImage: false, selectAll: () => {},
    reviewing: false, applyReview: () => {}, cancelReview: () => {},
    cropping: false, applyCrop: () => {}, cancelCrop: () => {},
    zoomStep: (_: 1 | -1) => {}, zoomFit: () => {},
  });
  actions.current = {
    // With words selected in the text tool, Ctrl+C copies the text instead of the image.
    copy: () => (tool === "ocr" && wordSel.size ? copyWords(false) : copy()),
    quickSave, saveAs, openFile, paste, pin: () => { pin(); }, deleteSelection, order, chooseTool,
    hasImage: !!source, selectAll: () => setSelected(annotations.map((a) => a.id)),
    reviewing, applyReview: applyReviewNow, cancelReview,
    cropping, applyCrop, cancelCrop,
    zoomStep: (dir: 1 | -1) => { zoomStep(dir); }, zoomFit: () => zoomTo(null),
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select")) return;
      const a = actions.current;
      const k = e.key.toLowerCase();
      let handled = true;
      if (a.reviewing && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "Enter" || e.key === "Escape")) {
        if (e.key === "Enter") a.applyReview();
        else a.cancelReview();
      } else if (a.cropping && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "Enter" || e.key === "Escape")) {
        if (e.key === "Enter") a.applyCrop();
        else a.cancelCrop();
      } else if (e.ctrlKey || e.metaKey) {
        // Undo and redo apply to the document, not to a crop being edited: leave the crop tool first.
        if (a.cropping && (k === "z" || k === "y")) a.cancelCrop();
        if (k === "c") a.copy();
        else if (k === "s" && e.shiftKey) a.saveAs();
        else if (k === "s") a.quickSave();
        else if (k === "o") a.openFile();
        else if (k === "p" && a.hasImage) a.pin();
        else if (k === "v") a.paste();
        else if (k === "z" && e.shiftKey) dispatch({ type: "redo" });
        else if (k === "z") dispatch({ type: "undo" });
        else if (k === "y") dispatch({ type: "redo" });
        else if (k === "a" && a.hasImage) { a.chooseTool("select"); a.selectAll(); }
        else if ((k === "=" || k === "+" || e.code === "NumpadAdd") && a.hasImage) a.zoomStep(1);
        else if ((k === "-" || e.code === "NumpadSubtract") && a.hasImage) a.zoomStep(-1);
        else if ((k === "0" || e.code === "Numpad0") && a.hasImage) a.zoomFit();
        else handled = false;
      } else if (!a.hasImage || e.altKey) {
        handled = false;
      } else if (e.key === "Delete" || e.key === "Backspace") a.deleteSelection();
      else if (e.key === "Escape" || k === "v") { a.chooseTool("select"); if (e.key === "Escape") setSelected([]); }
      else if (e.code === "Digit1") a.chooseTool("arrow");
      else if (e.code === "Digit2") a.chooseTool("text");
      else if (e.code === "Digit3") a.chooseTool("redact");
      else if (e.code === "Digit4") a.chooseTool("shape");
      else if (e.code === "Digit5") a.chooseTool("step");
      else if (e.code === "Digit6") a.chooseTool("pen");
      else if (k === "t") a.chooseTool("ocr");
      else if (k === "c") a.chooseTool("crop");
      else if (e.key === "]") a.order(true);
      else if (e.key === "[") a.order(false);
      else handled = false;
      if (handled) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="app">
      <header className="toolbar">
        <div className="group">
          <button onClick={() => capture("area")} title="Ctrl+Shift+2"><SquareDashed size={15} aria-hidden />{t.toolbar.area}</button>
          <button onClick={() => capture("window")} title="Ctrl+Shift+3"><AppWindow size={15} aria-hidden />{t.toolbar.window}</button>
          <button onClick={() => capture("fullscreen")} title="Ctrl+Shift+1"><Monitor size={15} aria-hidden />{t.toolbar.fullscreen}</button>
          <span className="sep" />
          <button onClick={openFile} title="Ctrl+O"><FolderOpen size={15} aria-hidden />{t.toolbar.open}</button>
          <button onClick={paste} title="Ctrl+V"><ClipboardPaste size={15} aria-hidden />{t.toolbar.paste}</button>
          <span className="sep" />
          <button onClick={() => setShowHistory(true)} title={t.toolbar.history}><History size={15} aria-hidden />{t.toolbar.history}</button>
          <button onClick={() => openSettings().catch((e) => notify(String(e), true))} title={t.toolbar.settings}><Settings size={15} aria-hidden />{t.toolbar.settings}</button>
        </div>
        <div className="group">
          {source && view && <span className="dim">{view.layout.width} × {view.layout.height}</span>}
          {source && view && (
            <button
              className={`zoom-level${zoomed || view.fit < view.fitScale - 1e-3 ? " zoomed" : ""}`} onClick={() => zoomTo(null)}
              title={t.toolbar.zoomHint} aria-label={t.toolbar.zoomLabel(zoomPercent(view.fit))}
            >{zoomPercent(view.fit)}</button>
          )}
          <button className="primary" disabled={!source || busy || reviewing} onClick={copy} title="Ctrl+C"><Copy size={15} aria-hidden />{t.toolbar.copy}</button>
          <button disabled={!source || busy || reviewing} onClick={quickSave} title="Ctrl+S"><Save size={15} aria-hidden />{t.toolbar.save}</button>
          <button disabled={!source || busy || reviewing} onClick={saveAs} title="Ctrl+Shift+S"><SaveAll size={15} aria-hidden />{t.toolbar.saveAs}</button>
          <button disabled={!source || busy || reviewing} onClick={pin} title={t.toolbar.pinHint}><Pin size={15} aria-hidden />{t.toolbar.pin}</button>
          <button
            className="drag-out" disabled={!source || busy || reviewing} onMouseDown={(e) => { if (e.button === 0) dragOut(); }}
            title={t.toolbar.dragHint}
          ><GripVertical size={15} aria-hidden />{t.toolbar.drag}</button>
        </div>
      </header>
      <ToolBar
        tool={tool} setTool={chooseTool} selection={selection} disabled={!source}
        canUndo={history.past.length > 0} canRedo={history.future.length > 0}
        onUndo={() => { if (cropping) cancelCrop(); dispatch({ type: "undo" }); }}
        onRedo={() => { if (cropping) cancelCrop(); dispatch({ type: "redo" }); }}
        onDelete={deleteSelection} onOrder={order} onStyleSelection={styleSelection}
        ocr={{ busy: ocrBusy, words: words.length, selected: wordSel.size, onCopySelected: () => copyWords(false), onCopyAll: () => copyWords(true) }}
        onAutoRedact={autoRedact} autoRedactBusy={redactBusy} autoRedactReviewing={reviewing}
        crop={{ active: cropping, size: cropDraft, isSet: !!userCrop, onApply: applyCrop, onCancel: cancelCrop, onReset: resetCrop }}
      />

      <main className="workspace">
        <div ref={stageRef} className={`stage${dragOver ? " drag" : ""}`}>
          <div
            ref={scrollRef}
            className={`stage-scroll${view && view.fit !== view.fitScale ? " zoomed" : ""}${spaceHeld ? " space-pan" : ""}${panning ? " panning" : ""}`}
            onPointerDownCapture={startPan}
            onMouseDownCapture={(e) => { if (e.button === 1 || (e.button === 0 && spaceHeld)) { e.preventDefault(); e.stopPropagation(); } }}
            onAuxClick={(e) => e.button === 1 && e.preventDefault()}
          >
          {source ? (
            <div className="zoom-frame">
            <div ref={wrapRef} className="canvas-wrap">
              <canvas ref={previewRef} className="preview" />
              {view && shownRc && (
                <AnnotationLayer
                  layout={view.layout} fit={view.fit} unit={u} annotations={shownAnnotations} rc={shownRc}
                  tool={tool} style={tools} selected={cropping ? [] : selected} editingId={editing?.id ?? null}
                  onSelect={setSelected} onCommit={commit}
                  onEditText={(id, isNew) => setEditing({ id, isNew })}
                />
              )}
              {view && tool === "ocr" && (
                <TextSelectLayer layout={view.layout} fit={view.fit} words={words} selected={wordSel} onSelect={setWordSel} />
              )}
              {view && reviewing && (
                <RedactReviewLayer
                  layout={view.layout} fit={view.fit} regions={review.regions} labels={t.review.categories}
                  onChange={(regions) => setReview({ ...review, regions })}
                />
              )}
              {view && cropping && img && (
                <CropLayer
                  layout={view.layout} fit={view.fit} imageW={img.info.width} imageH={img.info.height}
                  crop={cropDraft} onChange={setCropDraft} label={`${cropDraft.w} × ${cropDraft.h}`}
                />
              )}
              {view && editingAnn && (
                <TextEditor key={editingAnn.id} ann={editingAnn} layout={view.layout} fit={view.fit} onDone={finishText} onCancel={cancelText} />
              )}
            </div>
            </div>
          ) : (
            <div className="empty">
              <img className="empty-logo" src="/lumela.svg" alt="" width={96} height={96} />
              <h1>{t.empty.title}</h1>
              <dl>
                <dt>Ctrl+Shift+2</dt><dd>{t.empty.area}</dd>
                <dt>Ctrl+Shift+3</dt><dd>{t.empty.window}</dd>
                <dt>Ctrl+Shift+1</dt><dd>{t.empty.fullscreen}</dd>
                <dt>Ctrl+V / Ctrl+O</dt><dd>{t.empty.paste}</dd>
              </dl>
            </div>
          )}
          </div>
          {reviewing && (
            <div className="review-bar" role="dialog" aria-label={t.review.title}>
              <div>
                <strong>{t.review.summary(review.regions.filter((g) => g.on).length, review.regions.length)}</strong>
                <div className="dim">{t.review.hint}</div>
              </div>
              <button onClick={cancelReview} title="Esc">{t.review.cancel}</button>
              <button className="primary" onClick={applyReviewNow} title="Enter">
                {t.review.apply(review.regions.filter((g) => g.on).length)}
              </button>
            </div>
          )}
        </div>
        <Panel edgeBackground={img ? autoGradient(img.edge) : null} onError={(m) => notify(m, true)} />
      </main>

      {showPermission && <PermissionDialog onClose={() => setShowPermission(false)} />}
      {showHistory && <HistoryDrawer onClose={() => setShowHistory(false)} onError={(m) => notify(m, true)} />}
      {toast && (
        <div className={`toast${toast.error ? " error" : ""}`}>
          {toast.text}
          {toast.action && <button className="toast-action" onClick={toast.action.run}>{toast.action.label}</button>}
        </div>
      )}
    </div>
  );
}
