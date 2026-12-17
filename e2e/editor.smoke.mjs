// Browser smoke test of the editor against the Vite dev server with the dev-only
// Tauri mock (src/dev/browserMock.ts). Usage:
//   npm run dev   (in another terminal)
//   node e2e/editor.smoke.mjs [outDir]
// Env: CHROME_PATH (defaults to the usual Windows install), APP_URL.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? "e2e-out";
mkdirSync(out, { recursive: true });
const url = process.env.APP_URL ?? "http://localhost:1420/";
const executablePath = process.env.CHROME_PATH
  ?? (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/google-chrome");

const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
const errors = [];
const logs = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => (m.type() === "error" ? errors.push(m.text()) : logs.push(m.text())));

// Fixed layout: no auto-balance, known padding, so screenshot pixels map predictably.
await page.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, autoBackground: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0,
  }));
});
await page.goto(url);
await page.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
await page.waitForTimeout(300);

const box = await page.locator(".annotation-layer").boundingBox();
// Fake screenshot is 1280×800, padding 10% of 800 = 80px on each side → 1440×960 layout.
const LW = 1440, LH = 960, PAD = 80;
const at = (x, y) => ({ x: box.x + ((PAD + x) / LW) * box.width, y: box.y + ((PAD + y) / LH) * box.height });
const drag = async (a, b) => {
  const p = at(...a), q = at(...b);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move((p.x + q.x) / 2, (p.y + q.y) / 2, { steps: 4 });
  await page.mouse.move(q.x, q.y, { steps: 4 });
  await page.mouse.up();
};
// The editor reads the tool from React state and Konva redraws its hit graph on the next
// frame, so a click sent right after a shortcut can still reach the previous tool or miss
// the shape. Wait until the app has switched and drawn before using the pointer.
const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const useTool = async (key, tool) => {
  await page.keyboard.press(key);
  await page.waitForFunction((t) => window.__scs?.tool === t, tool, { timeout: 5000 });
  await frames();
};
const state = () => page.evaluate(() => {
  const s = window.__scs;
  return JSON.stringify({ tool: s.tool, selected: s.selected.map((id) => s.annotations.find((a) => a.id === id)?.kind), annotations: s.annotations.map((a) => a.kind), editingText: !!document.querySelector(".text-editor") });
});
const shot = (name) => page.screenshot({ path: join(out, `${name}.png`) });
const count = () => page.evaluate(() => document.querySelectorAll(".annotation-layer canvas").length);

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok, detail });

// Arrow
await useTool("Digit1", "arrow");
await drag([700, 600], [420, 190]);
// Shape (rectangle around the save button)
await useTool("Digit4", "shape");
await drag([100, 470], [300, 540]);
// Switching tools must not move the stage: the shape lands where the pointer was.
const shapeY = await page.evaluate(() => window.__scs.annotations.find((a) => a.kind === "shape")?.y);
check("tool switch keeps stage in place", Math.abs(shapeY - 470) < 3, `shape y=${shapeY}`);
// Redact (pixelate the email row)
await useTool("Digit3", "redact");
await drag([100, 165], [460, 200]);
// Text
await useTool("Digit2", "text");
const t = at(800, 360);
await page.mouse.click(t.x, t.y);
await shot("0-before-text");
await page.waitForSelector(".text-editor textarea", { timeout: 5000 }).catch(async (e) => {
  console.log("errors:", errors.join(" | "));
  throw e;
});
await page.keyboard.type("Click here");
await page.keyboard.press("Enter");
await page.waitForSelector(".text-editor", { state: "detached" });
await shot("1-annotated");

const undoEnabled = await page.locator('button[title^="Undo"]').isEnabled();
check("undo enabled after drawing", undoEnabled);

// Select tool, select the arrow by clicking its middle, then change colour to blue
await useTool("KeyV", "select");
const arrow = await page.evaluate(() => window.__scs.annotations.find((a) => a.kind === "arrow"));
const mid = at((arrow.x1 + arrow.x2) / 2, (arrow.y1 + arrow.y2) / 2);
await page.mouse.click(mid.x, mid.y);
const arrowSelected = await page
  .waitForFunction((id) => window.__scs.selected.length === 1 && window.__scs.selected[0] === id, arrow.id, { timeout: 5000 })
  .then(() => true, () => false);
check("click selects arrow", arrowSelected);
if (!arrowSelected) {
  await shot("2-arrow-not-selected");
  throw new Error(`clicking the arrow did not select it: ${await state()}`);
}
await page.locator('.colors .dot[title="#0a84ff"]').first().click();
await shot("2-arrow-selected-blue");

// Drag the arrow's head handle somewhere else
const head = at(arrow.x2, arrow.y2), newHead = at(560, 120);
await page.mouse.move(head.x, head.y);
await page.mouse.down();
await page.mouse.move(newHead.x, newHead.y, { steps: 6 });
await page.mouse.up();
await shot("3-arrow-redirected");

// Undo the redirect and the recolour
await page.keyboard.press("Control+z");
await page.keyboard.press("Control+z");
await shot("4-after-two-undos");

// Delete the selection, then undo it
await page.keyboard.press("Delete");
await shot("5-deleted");
await page.keyboard.press("Control+z");

// Step markers: each click adds the next number, deleting one closes the gap, undo restores it
const stepNumbers = () => page.evaluate(() => JSON.stringify(window.__scs.annotations.filter((a) => a.kind === "step").map((a) => a.n)));
await useTool("Digit5", "step");
for (const [x, y] of [[1000, 120], [1080, 120], [1160, 120]]) {
  const p = at(x, y);
  await page.mouse.click(p.x, p.y);
  await frames();
}
check("step clicks add 1, 2, 3", (await stepNumbers()) === "[1,2,3]", await stepNumbers());
await shot("5b-steps");
await useTool("KeyV", "select");
const step2 = await page.evaluate(() => window.__scs.annotations.find((a) => a.kind === "step" && a.n === 2));
const s2 = at(step2.x, step2.y);
await page.mouse.click(s2.x, s2.y);
const step2Selected = await page
  .waitForFunction((id) => window.__scs.selected.length === 1 && window.__scs.selected[0] === id, step2.id, { timeout: 5000 })
  .then(() => true, () => false);
check("click selects step marker", step2Selected);
await page.keyboard.press("Delete");
await frames();
check("deleting step 2 renumbers to 1, 2", (await stepNumbers()) === "[1,2]", await stepNumbers());
await shot("5c-step-deleted");
await page.keyboard.press("Control+z");
await frames();
check("undo brings back 1, 2, 3", (await stepNumbers()) === "[1,2,3]", await stepNumbers());

// Auto-redact shows what it found for a check before covering anything
const redactsBefore = await page.evaluate(() => window.__scs.annotations.filter((a) => a.kind === "redact").length);
await page.locator("button", { hasText: "Auto redact" }).click();
await page.waitForSelector(".review-bar", { timeout: 5000 });
check("auto-redact shows 4 areas to review", (await page.locator(".review-region").count()) === 4);
check("nothing is covered before applying", (await page.evaluate(() => window.__scs.annotations.filter((a) => a.kind === "redact").length)) === redactsBefore);
check("export is blocked while reviewing", await page.locator("button.primary", { hasText: "Copy" }).isDisabled());
await shot("6a-auto-redact-review");
// Skip one hit and add an area by dragging over the image.
await page.locator(".review-region").first().click();
check("clicked area is skipped", (await page.locator(".review-region.off").count()) === 1);
await drag([900, 700], [1000, 740]);
check("dragging adds an area", (await page.locator(".review-region").count()) === 5);
await page.locator(".review-bar button.primary").click();
await page.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("redacted"), null, { timeout: 5000 });
check("auto-redact reports 4 areas", (await page.locator(".toast").textContent()).startsWith("4 "));
const added = await page.evaluate((n) => window.__scs.annotations.filter((a) => a.kind === "redact").slice(n), redactsBefore);
check("applied areas are solid boxes", added.length === 4 && added.every((a) => a.mode === "solid"), JSON.stringify(added.map((a) => a.mode)));
await shot("6b-auto-redacted");

const redactions = () => page.evaluate(() => window.__scs.annotations.filter((a) => a.kind === "redact"));
const mockCalls = (cmd) => logs.filter((l) => l.includes(`[mock] ${cmd}`)).length;
const openReview = async () => {
  await page.locator("button", { hasText: "Auto redact" }).click();
  await page.waitForSelector(".review-bar", { timeout: 5000 });
};
const reviewOpen = () => page.locator(".review-bar").count().then((n) => n > 0);
check("manual redact tool keeps its own mode", (await redactions())[0]?.mode === "pixelate", JSON.stringify((await redactions()).map((a) => a.mode)));

// The saved file, not just the preview: under each auto redaction there is only the solid colour.
await page.keyboard.press("Control+s");
await page.waitForFunction(() => window.__lastExport?.cmd === "save_bytes", null, { timeout: 5000 });
const exported = await page.evaluate(async ({ pad, rects }) => {
  const raw = window.__lastExport.bytes;
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(Object.values(raw));
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0);
  const colours = rects.map((r) => {
    // A pixel in from each edge: the box edge is antialiased against the screenshot.
    const d = g.getImageData(Math.ceil(pad + r.x) + 1, Math.ceil(pad + r.y) + 1, Math.floor(r.w) - 2, Math.floor(r.h) - 2).data;
    const set = new Set();
    for (let i = 0; i < d.length; i += 4) set.add(`${d[i]},${d[i + 1]},${d[i + 2]},${d[i + 3]}`);
    return [...set];
  });
  return { width: bmp.width, height: bmp.height, colours };
}, { pad: PAD, rects: added });
check("export has the expected size", exported.width === LW && exported.height === LH, `${exported.width}×${exported.height}`);
check(
  "exported PNG has only the solid colour under each auto redaction",
  exported.colours.length === 4 && exported.colours.every((c) => c.length === 1 && c[0] === "17,17,17,255"),
  JSON.stringify(exported.colours.map((c) => c.slice(0, 3))),
);

// While the check is open nothing can be exported, by button or shortcut.
const before = (await redactions()).length;
await openReview();
const copies = mockCalls("copy_rgba"), saves = mockCalls("save_bytes");
check("save buttons are disabled while reviewing", await page.locator("button", { hasText: /^Save$/ }).isDisabled()
  && await page.locator("button", { hasText: "Save as" }).isDisabled() && await page.locator("button.drag-out").isDisabled());
check("auto redact button is disabled while reviewing", await page.locator("button", { hasText: "Auto redact" }).isDisabled());
await page.keyboard.press("Control+c");
await page.keyboard.press("Control+s");
await page.waitForTimeout(300);
check("Ctrl+C / Ctrl+S export nothing while reviewing", mockCalls("copy_rgba") === copies && mockCalls("save_bytes") === saves);
check("a blocked export says why", (await page.locator(".toast").textContent()).includes("Apply or cancel"));
await page.keyboard.press("Escape");
check("Esc closes the check", !(await reviewOpen()));
check("Esc covers nothing", (await redactions()).length === before);
await openReview();
await page.locator(".review-bar button", { hasText: "Cancel" }).click();
check("Cancel closes the check and covers nothing", !(await reviewOpen()) && (await redactions()).length === before);

// Skipping every area covers nothing.
await openReview();
for (const r of await page.locator(".review-region").all()) await r.click();
check("skipped areas read as skipped", (await page.locator(".review-region.off").count()) === 4);
check("cover button counts only areas left on", (await page.locator(".review-bar button.primary").textContent()) === "Cover 0");
await page.keyboard.press("Enter");
check("covering with everything skipped adds nothing", !(await reviewOpen()) && (await redactions()).length === before);

// The cover style from Settings is used, and Enter applies.
const setPrefs = (patch) => page.evaluate((patch) => {
  const raw = JSON.parse(localStorage.getItem("scs.settings.v1"));
  raw.state.prefs = { ...raw.state.prefs, ...patch };
  localStorage.setItem("scs.settings.v1", JSON.stringify(raw));
  window.dispatchEvent(new StorageEvent("storage", { key: "scs.settings.v1" }));
}, patch);
await setPrefs({ autoRedactMode: "blur" });
await page.waitForTimeout(200);
await openReview();
await page.keyboard.press("Enter");
await page.waitForFunction((n) => window.__scs.annotations.filter((a) => a.kind === "redact").length === n + 4, before, { timeout: 5000 });
check("auto redact uses the cover style from Settings", (await redactions()).slice(before).every((a) => a.mode === "blur"));
await page.keyboard.press("Control+z");
await frames();
check("one undo takes back the whole auto redact", (await redactions()).length === before);
await setPrefs({ autoRedactMode: "solid" });

// Text selection: drag over the server IP line, copy the selected words
await useTool("KeyT", "ocr");
await page.waitForSelector(".ocr-word");
await drag([100, 300], [400, 330]);
const selBtn = page.locator("button", { hasText: "Copy selected" });
check("text drag selects words", /\((\d+)\)/.test(await selBtn.textContent()) && !(await selBtn.textContent()).includes("(0)"));
await shot("7-text-selected");
await selBtn.click();
await page.waitForTimeout(200);
check("selected text copied", logs.some((l) => l.includes("[mock] copy_text") && l.includes("Server IP: 192.168.10.24")));
await page.keyboard.press("Escape");

// Export goes through the mock; check it received pixels
await page.locator("button.primary", { hasText: "Copy" }).click();
await page.waitForTimeout(500);
check("copy invoked mock", logs.some((l) => l.includes("[mock] copy_rgba")));

// No background: the output is the screenshot at its own size, fully opaque; a background brings the frame back
const sizeLabel = () => page.locator(".toolbar .dim").first().textContent();
const opaqueCorners = () => page.evaluate(() => {
  const c = document.querySelector(".preview");
  const ctx = c.getContext("2d");
  return [[0, 0], [c.width - 1, 0], [0, c.height - 1], [c.width - 1, c.height - 1]]
    .every(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3] === 255);
});
await page.locator("button.no-background").click();
await page.waitForFunction(() => document.querySelector(".toolbar .dim")?.textContent === "1280 × 800", null, { timeout: 5000 })
  .catch(() => {});
check("no background keeps the screenshot size", (await sizeLabel()) === "1280 × 800", await sizeLabel());
check("no background leaves no transparent margin", await opaqueCorners());
check("no background hides frame and ratio", (await page.locator(".panel h2", { hasText: /^Frame$/ }).count()) === 0);
await shot("6b-no-background");
await page.locator('.swatch[title="Azure"]').click();
await page.waitForFunction(() => document.querySelector(".toolbar .dim")?.textContent === "1440 × 960", null, { timeout: 5000 })
  .catch(() => {});
check("picking a background restores the frame", (await sizeLabel()) === "1440 × 960", await sizeLabel());

// Presets: save the current settings, change padding, re-apply
await page.locator("button", { hasText: "Save current settings" }).click();
await page.locator(".preset-name").fill("Blog");
await page.keyboard.press("Enter");
const paddingInput = page.locator(".slider", { has: page.locator("span", { hasText: /^Padding$/ }) }).locator('input[type="number"]');
await paddingInput.fill("40");
await page.locator(".preset button", { hasText: "Blog" }).click();
check("preset restores padding", (await paddingInput.inputValue()) === "10");

// History: open the drawer, reopen an entry, its saved annotations come back.
// A check left open belongs to the old image, so it goes away when another one opens.
await page.locator("button", { hasText: "Auto redact" }).click();
await page.waitForSelector(".review-bar", { timeout: 5000 });
await page.locator("button", { hasText: "History" }).first().click();
await page.waitForSelector(".history-item img");
await shot("8-history");
await page.locator(".history-item").first().click();
await page.waitForFunction(() => window.__scs.annotations.some((a) => a.id === "h1"), null, { timeout: 5000 });
check("history restores annotations", true);
check("opening another image drops the open check", (await page.locator(".review-bar").count()) === 0);
check("its areas were not applied to the new image", !(await page.evaluate(() => window.__scs.annotations.some((a) => a.kind === "redact" && a.mode === "solid"))));

check("no page errors", errors.length === 0, errors.join(" | "));

// Watermark: turning it on in the store changes the exported pixels near the bottom-right
const bottomRight = () => page.evaluate(() => {
  const c = document.querySelector(".preview");
  const d = c.getContext("2d").getImageData(Math.round(c.width * 0.75), Math.round(c.height * 0.93), Math.round(c.width * 0.2), Math.round(c.height * 0.05)).data;
  let sum = 0; for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
  return sum;
});
const enableCustomWatermark = () => page.evaluate(() => {
  const raw = JSON.parse(localStorage.getItem("scs.settings.v1"));
  raw.state.prefs = { ...raw.state.prefs, watermark: { enabled: true, text: "@lumela", position: "bottom-right", templates: [] } };
  localStorage.setItem("scs.settings.v1", JSON.stringify(raw));
  window.dispatchEvent(new StorageEvent("storage", { key: "scs.settings.v1" }));
});
// No forced watermark; a custom one appears only when the user turns it on.
const plain = await bottomRight();
await enableCustomWatermark();
await page.waitForTimeout(400);
check("custom watermark is drawn when enabled", (await bottomRight()) !== plain);
await shot("10-watermark");

// Zoom and pan: drawing, selecting, text selection and the auto redact check work at any zoom.
const zm = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
const zmLogs = [];
zm.on("pageerror", (e) => errors.push(String(e)));
zm.on("console", (m) => zmLogs.push(m.text()));
await zm.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, autoBackground: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0,
  }));
});
await zm.goto(url);
await zm.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
await zm.waitForTimeout(300);
const zframes = () => zm.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const zbox = () => zm.locator(".annotation-layer").boundingBox();
const zscale = async () => (await zbox()).width / LW;
const zat = async (x, y) => { const b = await zbox(); return { x: b.x + ((PAD + x) / LW) * b.width, y: b.y + ((PAD + y) / LH) * b.height }; };
const zimg = async (sx, sy) => { const b = await zbox(); return { x: ((sx - b.x) / b.width) * LW - PAD, y: ((sy - b.y) / b.height) * LH - PAD }; };
const scroller = zm.locator(".stage-scroll");
const viewCentre = async () => { const r = await scroller.boundingBox(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
const scrollPos = () => zm.evaluate(() => { const e = document.querySelector(".stage-scroll"); return { l: e.scrollLeft, t: e.scrollTop }; });
/** Scrolls so the image point (x, y) is at the centre of the viewport. */
const centreOn = async (x, y) => {
  const p = await zat(x, y), c = await viewCentre();
  await zm.evaluate(({ dx, dy }) => { const e = document.querySelector(".stage-scroll"); e.scrollLeft += dx; e.scrollTop += dy; }, { dx: p.x - c.x, dy: p.y - c.y });
  await zframes();
};
const zlabel = () => zm.locator("button.zoom-level").textContent();
const zTool = async (key, tool) => {
  await zm.keyboard.press(key);
  await zm.waitForFunction((t) => window.__scs?.tool === t, tool, { timeout: 5000 });
  await zframes();
};
const zdrag = async (a, b) => {
  await zm.mouse.move(a.x, a.y);
  await zm.mouse.down();
  await zm.mouse.move(b.x, b.y, { steps: 8 });
  await zm.mouse.up();
  await zframes();
};
const zanns = () => zm.evaluate(() => window.__scs.annotations);
const exportBytes = async () => {
  await zm.evaluate(() => { window.__lastExport = null; });
  await zm.keyboard.press("Control+s");
  await zm.waitForFunction(() => window.__lastExport?.cmd === "save_bytes", null, { timeout: 5000 });
  return zm.evaluate(async () => {
    const raw = window.__lastExport.bytes;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(Object.values(raw));
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext("2d");
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 7) h = (h * 31 + d[i]) >>> 0;
    return { size: `${bmp.width}×${bmp.height}`, hash: h };
  });
};

const fitScale = await zscale();
check("the editor starts fitted, at most 100%", fitScale <= 1 && (await zlabel()) === `${Math.round(fitScale * 100)}%`, `${await zlabel()} (${fitScale.toFixed(3)})`);
check("nothing scrolls while fitted", await zm.evaluate(() => { const e = document.querySelector(".stage-scroll"); return e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight; }));
// A rectangle drawn at fit, to compare with one drawn at 200%.
const want = { x: 100, y: 470, w: 200, h: 70 };
await zTool("Digit4", "shape");
await zdrag(await zat(want.x, want.y), await zat(want.x + want.w, want.y + want.h));
const atFit = (await zanns()).at(-1);
const exportFit = await exportBytes();

// Ctrl+= up to 200%, keeping the centre in place.
const centreBefore = await zimg(...Object.values(await viewCentre()));
for (let i = 0; i < 8 && (await zlabel()) !== "200%"; i++) { await zm.keyboard.press("Control+Equal"); await zframes(); }
check("Ctrl+= zooms in step by step to 200%", (await zlabel()) === "200%" && Math.abs((await zscale()) - 2) < 0.01, `${await zlabel()} ${(await zscale()).toFixed(3)}`);
const centreAfter = await zimg(...Object.values(await viewCentre()));
check("keyboard zoom keeps the centre in place", Math.hypot(centreAfter.x - centreBefore.x, centreAfter.y - centreBefore.y) < 2,
  `(${centreBefore.x.toFixed(1)},${centreBefore.y.toFixed(1)}) → (${centreAfter.x.toFixed(1)},${centreAfter.y.toFixed(1)})`);
check("a zoomed preview scrolls", await zm.evaluate(() => { const e = document.querySelector(".stage-scroll"); return e.classList.contains("zoomed") && e.scrollWidth > e.clientWidth; }));

// The same rectangle drawn at 200% lands on the same image pixels.
await zTool("Digit4", "shape");
await centreOn(want.x + want.w / 2, want.y + want.h / 2);
await zdrag(await zat(want.x, want.y), await zat(want.x + want.w, want.y + want.h));
const at200 = (await zanns()).at(-1);
const near = (a, b, tol) => ["x", "y", "w", "h"].every((k) => Math.abs(a[k] - b[k]) <= tol);
check("a shape drawn at 200% lands where it was meant to", near(at200, want, 0.75), JSON.stringify(["x", "y", "w", "h"].map((k) => +at200[k].toFixed(2))));
check("…on the same image pixels as one drawn at fit", near(at200, atFit, 1 / fitScale + 0.75), `fit ${JSON.stringify(["x", "y", "w", "h"].map((k) => +atFit[k].toFixed(2)))}`);
await zm.keyboard.press("Control+z");
await zframes();

// Selecting at 200%: click on the rectangle's top edge.
await zTool("KeyV", "select");
const edge = await zat(want.x + want.w / 2, atFit.y);
await zm.mouse.click(edge.x, edge.y);
check("clicking selects at 200%", await zm.waitForFunction((id) => window.__scs.selected[0] === id, atFit.id, { timeout: 5000 }).then(() => true, () => false));
await zm.keyboard.press("Escape");

// Export is unaffected by the zoom.
const export200 = await exportBytes();
check("export is the same at 200% as at fit", export200.size === "1440×960" && export200.hash === exportFit.hash, `${export200.size} ${export200.hash} vs ${exportFit.hash}`);
await zm.screenshot({ path: join(out, "16a-zoom-200.png") });

// Ctrl+wheel zooms at the cursor and keeps the point under it.
await centreOn(640, 300);
const cursor = await zat(640, 300);
await zm.mouse.move(cursor.x, cursor.y);
const scaleBeforeWheel = await zscale();
await zm.keyboard.down("Control");
await zm.mouse.wheel(0, -150);
await zm.keyboard.up("Control");
await zframes();
await zm.waitForTimeout(100);
const underCursor = await zimg(cursor.x, cursor.y);
check("Ctrl+wheel zooms in", (await zscale()) > scaleBeforeWheel + 0.1, `${scaleBeforeWheel.toFixed(2)} → ${(await zscale()).toFixed(2)}`);
check("Ctrl+wheel keeps the point under the cursor", Math.hypot(underCursor.x - 640, underCursor.y - 300) < 1.5, `(${underCursor.x.toFixed(2)},${underCursor.y.toFixed(2)})`);

// Pan with Space+drag and with the middle button; neither draws with the active tool.
await zTool("Digit4", "shape");
const count0 = (await zanns()).length;
let s0 = await scrollPos();
const vmid = await viewCentre();
await zm.keyboard.down("Space");
await zframes();
check("holding Space shows the pan cursor", await zm.evaluate(() => document.querySelector(".stage-scroll").classList.contains("space-pan")));
await zdrag(vmid, { x: vmid.x - 150, y: vmid.y - 100 });
await zm.keyboard.up("Space");
let s1 = await scrollPos();
check("Space+drag pans", Math.abs(s1.l - s0.l - 150) <= 2 && Math.abs(s1.t - s0.t - 100) <= 2, `${s1.l - s0.l}, ${s1.t - s0.t}`);
s0 = s1;
await zm.mouse.move(vmid.x, vmid.y);
await zm.mouse.down({ button: "middle" });
await zm.mouse.move(vmid.x + 80, vmid.y + 60, { steps: 6 });
await zm.mouse.up({ button: "middle" });
await zframes();
s1 = await scrollPos();
check("middle-button drag pans", Math.abs(s0.l - s1.l - 80) <= 2 && Math.abs(s0.t - s1.t - 60) <= 2, `${s0.l - s1.l}, ${s0.t - s1.t}`);
check("panning draws nothing", (await zanns()).length === count0);

// Text selection at zoom picks the words under the drag.
await zTool("KeyT", "ocr");
await zm.waitForSelector(".ocr-word");
await centreOn(250, 300);
await zdrag(await zat(100, 300), await zat(330, 320));
await zm.locator("button", { hasText: "Copy selected" }).click();
await zm.waitForTimeout(200);
check("text selection works when zoomed", zmLogs.some((l) => l.includes("[mock] copy_text") && l.includes("Server IP: 192.168.10.24")), zmLogs.filter((l) => l.includes("copy_text")).join(" | "));
await zm.keyboard.press("Escape");

// The auto redact check draws its areas over the right text when zoomed.
await centreOn(300, 180);
await zm.locator("button", { hasText: "Auto redact" }).click();
await zm.waitForSelector(".review-region", { timeout: 5000 });
const regionBox = await zm.locator(".review-region").first().boundingBox();
const emailAt = await zat(176 - 2.56, 172 - 2.56);
check("the auto redact check lines up when zoomed", Math.abs(regionBox.x - emailAt.x) < 2 && Math.abs(regionBox.y - emailAt.y) < 2 && Math.abs(regionBox.width - (200 + 5.12) * (await zscale())) < 3,
  `${regionBox.x.toFixed(1)},${regionBox.y.toFixed(1)} vs ${emailAt.x.toFixed(1)},${emailAt.y.toFixed(1)}`);
await zm.keyboard.press("Escape");

// Zoom stops where the canvas would get too big; Ctrl+0 and the label go back to fit; Ctrl+- goes below fit.
for (let i = 0; i < 20; i++) await zm.keyboard.press("Control+Equal");
await zframes();
const maxCanvas = await zm.evaluate(() => { const c = document.querySelector(".preview"); return Math.max(c.width, c.height) * 1; });
check("zoom stops at the canvas limit", (await zlabel()) === "800%" && maxCanvas <= 16384, `${await zlabel()} canvas ${maxCanvas}px`);
await zm.keyboard.press("Control+0");
await zframes();
check("Ctrl+0 fits the window again", Math.abs((await zscale()) - fitScale) < 1e-3 && !(await zm.evaluate(() => document.querySelector(".stage-scroll").classList.contains("zoomed"))));
await zm.keyboard.press("Control+Minus");
await zframes();
check("Ctrl+- zooms out below fit", (await zscale()) < fitScale - 0.01 && (await zlabel()) === "75%", await zlabel());
await zm.locator("button.zoom-level").click();
await zframes();
check("clicking the zoom label fits again", Math.abs((await zscale()) - fitScale) < 1e-3);
await zm.keyboard.press("Control+Equal");
await zm.keyboard.press("Control+Equal");
await zframes();
await zm.locator("button", { hasText: "History" }).first().click();
await zm.locator(".history-item").first().click();
await zm.waitForFunction(() => window.__scs.annotations.some((a) => a.id === "h1"), null, { timeout: 5000 });
await zframes();
check("opening another image fits it again", Math.abs((await zscale()) - fitScale) < 1e-3, (await zscale()).toFixed(3));
await zm.close();

// macOS permission dialog: shown when access is denied, Reset clears the grant and
// then opens System Settings.
const pp = await browser.newPage({ viewport: { width: 1200, height: 800 }, locale: "en-US" });
const permLogs = [];
pp.on("pageerror", (e) => errors.push(String(e)));
pp.on("console", (m) => permLogs.push(m.text()));
await pp.goto(url + "?perm=denied");
const dialog = pp.locator('[role="dialog"][aria-labelledby="perm-title"]');
await dialog.waitFor({ timeout: 15000 });
check("permission dialog shows when denied", await dialog.isVisible());
check("permission dialog explains a stale grant", (await dialog.textContent()).includes("Already turned on but still asked?"));
await pp.screenshot({ path: join(out, "11-permission.png") });
await dialog.getByRole("button", { name: "Reset permission" }).click();
await pp.waitForTimeout(300);
const iReset = permLogs.findIndex((l) => l.includes("[mock] reset_screen_permission"));
const iOpen = permLogs.findIndex((l) => l.includes("[mock] open_permission_settings"));
check("reset clears the grant, then opens System Settings", iReset >= 0 && iOpen > iReset, permLogs.join(" | "));
await dialog.getByRole("button", { name: "Restart" }).click();
await pp.waitForTimeout(200);
check("restart button invokes restart", permLogs.some((l) => l.includes("[mock] restart_app")));
await dialog.getByRole("button", { name: "Close" }).click();
check("permission dialog closes", await dialog.count() === 0);
await pp.close();
const granted = await browser.newPage({ locale: "en-US" });
await granted.goto(url);
await granted.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
await granted.waitForTimeout(300);
check("no permission dialog when granted", await granted.locator('[aria-labelledby="perm-title"]').count() === 0);
await granted.close();

// "Look for sensitive text when an image opens" opens the check on its own, nothing covered yet.
const onLoad = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
onLoad.on("pageerror", (e) => errors.push(String(e)));
await onLoad.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({ state: { prefs: { autoRedactOnLoad: true } }, version: 0 }));
});
await onLoad.goto(url);
const autoCheck = await onLoad.waitForSelector(".review-bar", { timeout: 15000 }).then(() => true, () => false);
check("redact on open shows the check first", autoCheck);
check("redact on open covers nothing before the check", await onLoad.evaluate(() => !window.__scs.annotations.some((a) => a.kind === "redact")));
check("redact on open blocks copy until the check is done", await onLoad.locator("button.primary", { hasText: "Copy" }).isDisabled());
await onLoad.screenshot({ path: join(out, "12-redact-on-open.png") });
await onLoad.close();

// Settings window renders every tab
const sp = await browser.newPage({ viewport: { width: 800, height: 640 }, locale: "en-US" });
sp.on("pageerror", (e) => errors.push(String(e)));
await sp.goto(url + "?view=settings");
for (const tab of ["General", "Shortcuts", "Export", "Watermark", "Text recognition"]) {
  await sp.locator("nav button", { hasText: tab }).click();
  await sp.waitForSelector(".settings-body > *");
  await sp.screenshot({ path: join(out, `9-settings-${tab}.png`) });
}
check("settings tabs render without errors", errors.length === 0, errors.join(" | "));

// Auto redaction settings: solid by default, the IBAN category, and the choice is saved.
await sp.locator("nav button", { hasText: "Text recognition" }).click();
const coverWith = sp.locator("label.field", { hasText: "Cover with" }).locator("select");
check("auto redact covers with solid boxes by default", (await coverWith.inputValue()) === "solid");
check("IBAN category can be turned on and off", (await sp.getByText("Bank account numbers (IBAN)").count()) === 1);
// Phone numbers are off until the user turns them on, and the choice is saved.
const phoneToggle = sp.locator("label.toggle", { hasText: "Phone numbers" }).locator("input");
check("phone numbers are off by default", (await phoneToggle.count()) === 1 && !(await phoneToggle.isChecked()));
await phoneToggle.check();
const savedPhones = await sp.evaluate(() => JSON.parse(localStorage.getItem("scs.settings.v1")).state.prefs.autoRedact.phones);
check("phone numbers can be turned on and the choice is saved", savedPhones === true, String(savedPhones));
await phoneToggle.uncheck();
await coverWith.selectOption("pixelate");
const savedMode = await sp.evaluate(() => JSON.parse(localStorage.getItem("scs.settings.v1")).state.prefs.autoRedactMode);
check("chosen cover style is saved", savedMode === "pixelate", savedMode);

await browser.close();
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? "  — " + r.detail : ""}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
