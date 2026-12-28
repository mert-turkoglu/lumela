// Dev-only: lets the editor run in a normal browser (npm run dev) with a synthetic
// screenshot, so the UI can be exercised without the Tauri shell. Never bundled in
// production builds (guarded by import.meta.env.DEV in main.tsx).
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";

/** Another screenshot to show, with what the real OCR and auto redact gave for it (scripts/docs-scene.mjs). */
interface Scene { width: number; height: number; rgba: string; ocr: unknown; hits: unknown[] }
const scene = (window as unknown as { __scene?: Scene }).__scene;

const W = scene?.width ?? 1280, H = scene?.height ?? 800;

function fakeScreenshot(): Uint8ClampedArray {
  if (scene) return Uint8ClampedArray.from(atob(scene.rgba), (ch) => ch.charCodeAt(0));
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#f1f3f5"; g.fillRect(80, 60, W - 160, 56);
  g.fillStyle = "#1f2328"; g.font = "600 28px Segoe UI, sans-serif"; g.fillText("Account settings", 110, 98);
  g.font = "20px Segoe UI, sans-serif";
  const rows = [
    "Email: jane.doe@example.com",
    "Card: 4111 1111 1111 1111",
    "Server IP: 192.168.10.24",
    "API key: sk-live-9fJ2kLm8QpRt5vXz1aBc",
  ];
  rows.forEach((t, i) => g.fillText(t, 110, 190 + i * 64));
  g.fillStyle = "#0a84ff"; g.fillRect(110, 480, 180, 48);
  g.fillStyle = "#fff"; g.fillText("Save", 175, 512);
  return g.getImageData(0, 0, W, H).data;
}

/** Word boxes matching the text drawn by fakeScreenshot (20px Segoe UI ≈ 10px per char). */
function fakeOcr() {
  const rows = ["Email: jane.doe@example.com", "Card: 4111 1111 1111 1111", "Server IP: 192.168.10.24", "API key: sk-live-9fJ2kLm8QpRt5vXz1aBc"];
  return {
    lines: rows.map((text, i) => {
      let x = 110;
      const y = 190 + i * 64 - 18;
      const words = text.split(" ").map((t) => {
        const w = { text: t, x, y, w: t.length * 10, h: 24 };
        x += t.length * 10 + 6;
        return w;
      });
      return { text, words };
    }),
  };
}

export function installBrowserMock() {
  const params = new URLSearchParams(location.search);
  // A pin window is labelled pin-<n>; ?view=pin&label=pin-1 opens one.
  mockWindows(params.get("view") === "pin" ? params.get("label") ?? "pin-1" : params.get("view") ?? "main");
  const pixels = fakeScreenshot();
  let current = { id: 1, width: W, height: H, source: "file", historyId: null as string | null };
  const savedState = JSON.stringify({
    annotations: [{ id: "h1", kind: "arrow", x1: 900, y1: 600, x2: 700, y2: 400, cx: 0, cy: 0, style: "straight", color: "#34c759", width: 6 }],
  });
  // Editor state the editor saved per history entry, returned when it is reopened.
  const putStates = new Map<string, string>();
  // ?perm=denied simulates macOS without Screen Recording access.
  let lastHeaders: Record<string, string> = {};
  let permission = new URLSearchParams(location.search).get("perm") ?? "granted";
  let appSettings = { hideAtLaunch: false, hideEditorWhileCapturing: true, keepHistory: true, historyLimit: 200 };
  // ?history=empty starts with nothing in the history.
  let historyEntries = new URLSearchParams(location.search).get("history") === "empty"
    ? [] : [{ id: "100-1", created: Date.UTC(2026, 10, 10, 9, 30), source: "area", width: W, height: H }];
  mockIPC(async (cmd, args) => {
    switch (cmd) {
      case "current_info": return current;
      case "history_list": return historyEntries;
      case "history_clear": {
        const n = historyEntries.length;
        historyEntries = [];
        console.info("[mock]", cmd, n);
        return n;
      }
      case "history_thumb": {
        const c = document.createElement("canvas");
        c.width = 160; c.height = 100;
        c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(pixels), W, H), 0, 0, 0, 0, 160, 100);
        return await (await new Promise<Blob>((r) => c.toBlob((b) => r(b!)))).arrayBuffer();
      }
      case "history_open": {
        current = { ...current, id: current.id + 1, source: "history", historyId: (args as { id: string }).id };
        const { emit } = await import("@tauri-apps/api/event");
        await emit("image-loaded", current);
        return current;
      }
      case "history_get_state": return current.historyId ? (putStates.get(current.historyId) ?? savedState) : null;
      case "history_put_state": {
        const { id, state } = args as { id: string; state: string };
        putStates.set(id, state);
        return null;
      }
      case "history_delete": return null;
      case "get_app_settings": return appSettings;
      case "set_app_settings":
        appSettings = (args as { value: typeof appSettings }).value;
        console.info("[mock]", cmd, JSON.stringify(appSettings));
        return null;
      case "plugin:autostart|is_enabled": return false;
      case "current_pixels": return pixels.buffer.slice(0);
      case "default_save_dir": return "C:\\Users\\dev\\Pictures\\Lumela";
      case "get_shortcuts": return { area: "ctrl+shift+Digit2", window: "ctrl+shift+Digit3", fullscreen: "ctrl+shift+Digit1" };
      case "ocr_current": return scene?.ocr ?? fakeOcr();
      case "ocr_languages": return [{ tag: "en-US", name: "English (United States)" }];
      case "detect_sensitive": {
        if (scene) return scene.hits;
        const ocr = fakeOcr();
        const hits = ocr.lines.slice(0, 4).map((l, i) => {
          const w = l.words[l.words.length - 1];
          const first = i === 1 ? l.words[1] : w;
          return { category: ["email", "credit-card", "ip-address", "api-key"][i], x: first.x, y: w.y, w: w.x + w.w - first.x, h: w.h };
        });
        // Single custom words only, compared whole; the real matching is in redact.rs.
        const custom = new Set(((args as { categories?: { customWords?: string[] } }).categories?.customWords ?? [])
          .map((word) => word.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase()).filter(Boolean));
        for (const w of ocr.lines.flatMap((l) => l.words)) {
          if (custom.has(w.text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase())) hits.push({ category: "custom-word", x: w.x, y: w.y, w: w.w, h: w.h });
        }
        return hits;
      }
      case "pin_image": {
        const n = (args as Uint8Array).length ?? Object.keys(args as object).length;
        console.info("[mock] pin_image", n);
        (window as unknown as { __lastExport: unknown }).__lastExport = { cmd, bytes: args };
        return "pin-1";
      }
      case "pin_info": return { width: W, height: H };
      case "pin_pixels": return pixels.buffer.slice(0);
      case "pin_close": case "pin_open_in_editor":
        console.info("[mock]", cmd, JSON.stringify(args));
        return null;
      case "plugin:window|set_size": case "plugin:window|start_dragging": case "plugin:window|show":
        console.info("[mock]", cmd, JSON.stringify(args));
        return null;
      case "screen_permission": return permission;
      case "reset_screen_permission":
        console.info("[mock]", cmd);
        permission = "denied";
        return permission;
      case "open_permission_settings": case "restart_app":
        console.info("[mock]", cmd);
        return null;
      case "copy_rgba": case "save_bytes": case "set_shortcuts": case "suspend_shortcuts": case "copy_text": {
        console.info("[mock]", cmd, args);
        // Keep the exported bytes (and headers) so the smoke test can check what would reach the file or clipboard.
        const headers = lastHeaders;
        if (cmd === "save_bytes" || cmd === "copy_rgba") (window as unknown as { __lastExport: unknown }).__lastExport = { cmd, bytes: args, headers };
        if (cmd !== "save_bytes") return null;
        const path = decodeURIComponent(headers.path ?? "");
        return path || `C:\\mock\\saved.${headers.ext ?? "png"}`;
      }
      // Save As: the path the smoke test put in window.__saveAsPath (null = cancelled).
      case "plugin:dialog|save":
        console.info("[mock]", cmd, JSON.stringify(args));
        (window as unknown as { __saveDialog: unknown }).__saveDialog = args;
        return (window as unknown as { __saveAsPath?: string | null }).__saveAsPath ?? null;
      default:
        console.info("[mock] unhandled", cmd, args);
        return null;
    }
  }, { shouldMockEvents: true });
  // mockIPC drops the options of invoke(); keep the headers, which carry save_bytes' format and quality.
  const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: unknown, o?: { headers?: unknown }) => Promise<unknown> } }).__TAURI_INTERNALS__;
  const inner = internals.invoke;
  internals.invoke = (cmd, args, options) => {
    const h = options?.headers;
    lastHeaders = h instanceof Headers ? Object.fromEntries(h.entries()) : ((h ?? {}) as Record<string, string>);
    return inner(cmd, args, options);
  };
}
