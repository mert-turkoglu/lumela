import { disable as disableAutostart, enable as enableAutostart, isEnabled as autostartEnabled } from "@tauri-apps/plugin-autostart";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import ShortcutSettings from "../editor/ShortcutSettings";
import { LANGUAGES, useT } from "../i18n";
import {
  AppSettings, defaultSaveDir, getAppSettings, historyClear, OcrLanguage, ocrLanguages, RedactCategories, setAppSettings,
} from "../lib/ipc";
import { historyLimitOptions } from "../lib/historyLimit";
import type { RedactMode } from "../lib/annotations";
import { AppPrefs, useStore } from "../lib/store";
import { checkForUpdate, installUpdate } from "../lib/updates";
import { Slider, Toggle } from "../ui/controls";
import { clampQuality, EXPORT_FORMATS, ExportFormat, labelFor, MAX_QUALITY, MIN_QUALITY, usesQuality } from "../lib/exportFormat";

type Tab = "general" | "shortcuts" | "export" | "watermark" | "ocr";
const TAB_IDS: Tab[] = ["general", "shortcuts", "export", "watermark", "ocr"];
const isTab = (t: string | null): t is Tab => TAB_IDS.includes(t as Tab);

function General() {
  const t = useT();
  const { prefs, setPrefs } = useStore();
  const [app, setApp] = useState<AppSettings | null>(null);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getAppSettings().then(setApp).catch((e) => setError(String(e)));
    autostartEnabled().then(setAutostart).catch(() => setAutostart(null));
  }, []);
  const update = (p: Partial<AppSettings>) => {
    if (!app) return;
    const next = { ...app, ...p };
    setApp(next);
    setAppSettings(next).catch((e) => setError(String(e)));
  };
  const toggleAutostart = async (on: boolean) => {
    try {
      await (on ? enableAutostart() : disableAutostart());
      setAutostart(await autostartEnabled());
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <>
      <label className="field">
        <span>{t.settings.language}</span>
        <select value={prefs.language} onChange={(e) => setPrefs({ language: e.target.value as AppPrefs["language"] })}>
          <option value="auto">{t.settings.languageAuto}</option>
          {LANGUAGES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </label>
      {autostart !== null && <Toggle label={t.settings.launchAtLogin} checked={autostart} onChange={toggleAutostart} />}
      {app && (
        <>
          <Toggle label={t.settings.hideAtLaunch} checked={app.hideAtLaunch} onChange={(hideAtLaunch) => update({ hideAtLaunch })} />
          <Toggle
            label={t.settings.hideWhileCapturing} checked={app.hideEditorWhileCapturing}
            onChange={(hideEditorWhileCapturing) => update({ hideEditorWhileCapturing })}
          />
          <Toggle label={t.settings.keepHistory} checked={app.keepHistory} onChange={(keepHistory) => update({ keepHistory })} />
          {app.keepHistory && (
            <label className="field">
              <span>{t.settings.historyLimit}</span>
              <select value={app.historyLimit} onChange={(e) => update({ historyLimit: +e.target.value })}>
                {historyLimitOptions(app.historyLimit).map((n) => <option key={n} value={n}>{t.settings.historyLimitOption(n)}</option>)}
              </select>
            </label>
          )}
          <ClearHistory onError={setError} />
        </>
      )}
      <Toggle label={t.settings.sound} checked={prefs.sounds} onChange={(sounds) => setPrefs({ sounds })} />
      {error && <p className="error">{error}</p>}
      <Updates />
    </>
  );
}

/** "Clear history" with a confirmation in the app's own dialog. */
function ClearHistory({ onError }: { onError: (m: string) => void }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<number | null>(null);
  const clear = async () => {
    setBusy(true);
    try {
      setDone(await historyClear());
      setConfirming(false);
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setConfirming(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming]);
  return (
    <>
      <div className="row">
        <button className="clear-history" onClick={() => { setDone(null); setConfirming(true); }}>{t.settings.clearHistory}</button>
        {done !== null && <span className="dim">{t.settings.historyCleared(done)}</span>}
      </div>
      {confirming && (
        <div className="drawer-backdrop center" onMouseDown={(e) => e.target === e.currentTarget && !busy && setConfirming(false)}>
          <div className="dialog" role="alertdialog" aria-labelledby="clear-history-title" aria-describedby="clear-history-body">
            <h2 id="clear-history-title">{t.settings.clearHistoryTitle}</h2>
            <p id="clear-history-body">{t.settings.clearHistoryBody}</p>
            <div className="row end">
              <button onClick={() => setConfirming(false)} disabled={busy} autoFocus>{t.common.cancel}</button>
              <button className="primary danger" onClick={clear} disabled={busy}>{t.settings.clearHistoryConfirm}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Export() {
  const t = useT();
  const { prefs, setPrefs } = useStore();
  const [defaultDir, setDefaultDir] = useState("");
  useEffect(() => { defaultSaveDir().then(setDefaultDir).catch(() => {}); }, []);
  return (
    <>
      <label className="field">
        <span>{t.settings.format}</span>
        <select value={prefs.format} onChange={(e) => setPrefs({ format: e.target.value as ExportFormat })}>
          {EXPORT_FORMATS.map((f) => <option key={f} value={f}>{labelFor(f)}</option>)}
        </select>
      </label>
      {usesQuality(prefs.format) && (
        <>
          <Slider
            label={t.settings.quality} value={prefs.quality} min={MIN_QUALITY} max={MAX_QUALITY}
            onChange={(quality) => setPrefs({ quality: clampQuality(quality) })}
          />
          <p className="dim">{t.settings.qualityHint}</p>
        </>
      )}
      <label className="field">
        <span>{t.settings.fileName}</span>
        <input value={prefs.fileNameTemplate} onChange={(e) => setPrefs({ fileNameTemplate: e.target.value })} />
      </label>
      <div className="field">
        <span>{t.settings.saveFolder}</span>
        <div className="row">
          <code className="path" title={prefs.saveDir || defaultDir}>{prefs.saveDir || defaultDir}</code>
          <button onClick={async () => { const d = await open({ directory: true }); if (typeof d === "string") setPrefs({ saveDir: d }); }}>{t.common.change}</button>
          {prefs.saveDir && <button onClick={() => setPrefs({ saveDir: "" })}>{t.common.reset}</button>}
        </div>
      </div>
      <Toggle label={t.settings.hideAfterCopy} checked={prefs.closeAfterCopy} onChange={(closeAfterCopy) => setPrefs({ closeAfterCopy })} />
      <Toggle
        label={t.settings.compress} checked={prefs.compressPng} onChange={(compressPng) => setPrefs({ compressPng })}
        hint={t.settings.compressHint}
      />
      <p className="dim">{t.settings.compressAlt}</p>
    </>
  );
}

function WatermarkTab() {
  const t = useT();
  const { prefs, setPrefs } = useStore();
  const wm = prefs.watermark;
  const set = (p: Partial<typeof wm>) => setPrefs({ watermark: { ...wm, ...p } });
  return (
    <>
      <Toggle label={t.settings.watermarkOn} checked={wm.enabled} onChange={(enabled) => set({ enabled })} />
      <label className="field">
        <span>{t.settings.watermarkText}</span>
        <input value={wm.text} onChange={(e) => set({ text: e.target.value })} />
      </label>
      <label className="field">
        <span>{t.settings.position}</span>
        <select value={wm.position} onChange={(e) => set({ position: e.target.value as typeof wm.position })}>
          {(["bottom-right", "bottom-center", "bottom-left"] as const).map((p) => (
            <option key={p} value={p}>{t.settings.positions[p]}</option>
          ))}
        </select>
      </label>
      <h3>{t.settings.templates}</h3>
      <div className="presets">
        {wm.templates.map((tpl) => (
          <span key={tpl} className={`preset${tpl === wm.text ? " active" : ""}`}>
            <button onClick={() => set({ text: tpl })} title={t.settings.useTemplate}>{tpl}</button>
            <button className="x" onClick={() => set({ templates: wm.templates.filter((x) => x !== tpl) })} aria-label={`${t.panel.remove} ${tpl}`}>×</button>
          </span>
        ))}
      </div>
      <button
        disabled={!wm.text.trim() || wm.templates.includes(wm.text)}
        onClick={() => set({ templates: [...wm.templates, wm.text] })}
      >{t.settings.saveTemplate}</button>
    </>
  );
}

function Updates() {
  const t = useT();
  const [state, setState] = useState<"idle" | "checking" | "none" | "error" | "available" | "installing">("idle");
  const [info, setInfo] = useState("");
  const [update, setUpdate] = useState<import("@tauri-apps/plugin-updater").Update | null>(null);
  const checkNow = async () => {
    setState("checking");
    const s = await checkForUpdate();
    if (s.kind === "available") { setUpdate(s.update); setInfo(s.update.version); setState("available"); }
    else if (s.kind === "error") { setInfo(s.message); setState("error"); }
    else setState("none");
  };
  return (
    <>
      <h3>{t.settings.updates}</h3>
      <div className="row">
        <button onClick={checkNow} disabled={state === "checking" || state === "installing"}>{t.settings.checkUpdates}</button>
        {state === "checking" && <span className="dim">{t.settings.checking}</span>}
        {state === "none" && <span className="dim">{t.settings.upToDate}</span>}
        {state === "error" && <span className="error" title={info}>{t.settings.checkFailed}</span>}
        {state === "available" && update && (
          <button className="primary" onClick={() => { setState("installing"); installUpdate(update).then(() => setState("available"), (e) => { setInfo(String(e)); setState("error"); }); }}>
            {t.settings.install(info)}
          </button>
        )}
        {state === "installing" && <span className="dim">{t.settings.downloading}</span>}
      </div>
    </>
  );
}

const REDACT_MODES: RedactMode[] = ["solid", "pixelate", "blur"];
const CATEGORIES: Exclude<keyof RedactCategories, "customWords">[] = ["emails", "creditCards", "ibans", "nationalIds", "ipAddresses", "apiKeys", "phones"];

function Ocr() {
  const t = useT();
  const { prefs, setPrefs } = useStore();
  const [langs, setLangs] = useState<OcrLanguage[] | null>(null);
  useEffect(() => { ocrLanguages().then(setLangs).catch(() => setLangs([])); }, []);
  return (
    <>
      <label className="field">
        <span>{t.settings.ocrLanguage}</span>
        <select value={prefs.ocrLanguage} onChange={(e) => setPrefs({ ocrLanguage: e.target.value })}>
          <option value="">{t.settings.ocrSystem}</option>
          {langs?.map((l) => <option key={l.tag} value={l.tag}>{l.name}</option>)}
        </select>
      </label>
      <h3>{t.settings.autoRedact}</h3>
      <label className="field">
        <span>{t.settings.autoRedactMode}</span>
        <select value={prefs.autoRedactMode} onChange={(e) => setPrefs({ autoRedactMode: e.target.value as RedactMode })}>
          {REDACT_MODES.map((m) => <option key={m} value={m}>{t.tools.redactModes[m]}</option>)}
        </select>
      </label>
      <p className="dim">{t.settings.autoRedactModeHint}</p>
      {CATEGORIES.map((k) => (
        <Toggle key={k} label={t.settings.categories[k]} checked={prefs.autoRedact[k]} onChange={(v) => setPrefs({ autoRedact: { ...prefs.autoRedact, [k]: v } })} />
      ))}
      <label className="field">
        <span>{t.settings.customWords}</span>
        <textarea
          rows={4}
          spellCheck={false}
          value={prefs.autoRedact.customWords.join("\n")}
          onChange={(e) => setPrefs({ autoRedact: { ...prefs.autoRedact, customWords: e.target.value.split("\n") } })}
        />
      </label>
      <p className="dim">{t.settings.customWordsHint}</p>
      <Toggle
        label={t.settings.redactOnLoad} checked={prefs.autoRedactOnLoad}
        onChange={(autoRedactOnLoad) => setPrefs({ autoRedactOnLoad })}
      />
      <p className="dim">{t.settings.ocrPrivacy}</p>
    </>
  );
}

export default function Settings() {
  const t = useT();
  const initial = new URLSearchParams(location.search).get("tab");
  const [tab, setTab] = useState<Tab>(isTab(initial) ? initial : "general");
  useEffect(() => {
    const un = listen<string>("settings-tab", (e) => isTab(e.payload) && setTab(e.payload));
    return () => { un.then((f) => f()); };
  }, []);
  return (
    <div className="settings">
      <nav>
        <div className="brand"><img src="/lumela.svg" alt="" width={28} height={28} /><span>Lumela</span></div>
        {TAB_IDS.map((id) => (
          <button key={id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{t.settings.tabs[id]}</button>
        ))}
      </nav>
      <main>
        <h1>{t.settings.tabs[tab]}</h1>
        <div className="settings-body">
          {tab === "general" && <General />}
          {tab === "shortcuts" && <ShortcutSettings />}
          {tab === "export" && <Export />}
          {tab === "watermark" && <WatermarkTab />}
          {tab === "ocr" && <Ocr />}
        </div>
      </main>
    </div>
  );
}
