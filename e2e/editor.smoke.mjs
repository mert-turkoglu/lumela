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

// Crop: draw, resize, move, cancel, apply, undo/redo; annotations, export, auto redact and history follow it.
const cr = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
cr.on("pageerror", (e) => errors.push(String(e)));
await cr.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, autoBackground: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0,
  }));
});
await cr.goto(url);
await cr.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
await cr.waitForTimeout(300);
const cframes = () => cr.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
// While cropping (and before any crop) the preview shows the whole 1280×800 screenshot at the usual layout.
const cbox = async () => cr.locator(".annotation-layer").boundingBox();
const cat = async (x, y) => { const b = await cbox(); return { x: b.x + ((PAD + x) / LW) * b.width, y: b.y + ((PAD + y) / LH) * b.height }; };
const cdrag = async (a, b, steps = 8) => {
  await cr.mouse.move(a.x, a.y);
  await cr.mouse.down();
  await cr.mouse.move(b.x, b.y, { steps });
  await cr.mouse.up();
  await cframes();
};
const cstate = () => cr.evaluate(() => ({ crop: window.__scs.crop, draft: window.__scs.cropDraft, tool: window.__scs.tool, annotations: window.__scs.annotations }));
const cTool = async (key, tool) => {
  await cr.keyboard.press(key);
  await cr.waitForFunction((t) => window.__scs?.tool === t, tool, { timeout: 5000 });
  await cframes();
};
const sizeText = () => cr.locator(".toolbar .dim").first().textContent();

// A rectangle annotation on the Save button, to follow through the crop.
await cTool("Digit4", "shape");
await cdrag(await cat(110, 480), await cat(290, 528));
const rect0 = (await cstate()).annotations.at(-1);

await cTool("KeyC", "crop");
check("C starts the crop tool on the whole screenshot", (await cr.locator(".crop-layer").count()) === 1 && JSON.stringify((await cstate()).draft) === '{"x":0,"y":0,"w":1280,"h":800}', JSON.stringify((await cstate()).draft));
check("the crop tool offers Apply and Cancel", (await cr.locator(".toolbar2 button", { hasText: "Apply" }).count()) === 1 && (await cr.locator(".toolbar2 button", { hasText: "Cancel" }).count()) === 1);
check("there is nothing to reset before a crop is set", (await cr.locator(".toolbar2 button", { hasText: "Reset crop" }).count()) === 0);
// Drawing a new rectangle needs a press outside the current box; the whole image is the box, so drag its corner handles first.
const handle = async (h) => { const b = await cr.locator(`.crop-handle.${h}`).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
const fitNow = (await cbox()).width / LW;
let hp = await handle("nw");
await cdrag(hp, { x: hp.x + 100 * fitNow, y: hp.y + 400 * fitNow });
hp = await handle("se");
await cdrag(hp, { x: hp.x - 680 * fitNow, y: hp.y - 200 * fitNow });
let d = (await cstate()).draft;
check("dragging the corner handles resizes the crop", Math.abs(d.x - 100) <= 1 && Math.abs(d.y - 400) <= 1 && Math.abs(d.w - 500) <= 2 && Math.abs(d.h - 200) <= 2, JSON.stringify(d));
check("the toolbar shows the crop size", (await cr.locator(".toolbar2 .crop-dims").textContent()) === `${d.w} × ${d.h}`);
// Move it by dragging inside, then draw a fresh one outside it.
const inside = await cat(d.x + d.w / 2, d.y + d.h / 2);
await cdrag(inside, { x: inside.x - 50 * fitNow, y: inside.y + 30 * fitNow });
const d2 = (await cstate()).draft;
check("dragging inside moves the crop without resizing", Math.abs(d2.x - (d.x - 50)) <= 1 && Math.abs(d2.y - (d.y + 30)) <= 1 && d2.w === d.w && d2.h === d.h, JSON.stringify(d2));
await cdrag(await cat(900, 100), await cat(700, 20));
d = (await cstate()).draft;
check("dragging outside draws a new crop", Math.abs(d.x - 700) <= 1 && Math.abs(d.y - 20) <= 1 && Math.abs(d.w - 200) <= 2 && Math.abs(d.h - 80) <= 2, JSON.stringify(d));
await cdrag(await cat(1100, 100), await cat(1600, 900));
d = (await cstate()).draft;
check("a crop stops at the image edge", d.x + d.w === 1280 && d.y + d.h === 800, JSON.stringify(d));
check("the annotations are still shown over the whole screenshot", (await cstate()).annotations.length === 1);
await cr.screenshot({ path: join(out, "15a-crop-editing.png") });

// Saving while cropping is blocked until the crop is applied or cancelled.
const cLogs = [];
cr.on("console", (m) => cLogs.push(m.text()));
await cr.keyboard.press("Control+s");
await cr.waitForTimeout(300);
check("saving while cropping says to finish first", (await cr.locator(".toast").textContent()).includes("Apply or cancel the crop") && !cLogs.some((l) => l.includes("[mock] save_bytes")));
await cr.keyboard.press("Escape");
await cframes();
let st = await cstate();
check("Esc cancels the crop", st.crop === null && st.draft === null && st.tool === "select" && (await cr.locator(".crop-layer").count()) === 0);
check("cancelling leaves the annotations where they were", JSON.stringify(st.annotations[0]) === JSON.stringify(rect0));

// Crop around the Save button and apply with Enter.
await cTool("KeyC", "crop");
hp = await handle("nw");
await cdrag(hp, { x: hp.x + 100 * fitNow, y: hp.y + 400 * fitNow });
hp = await handle("se");
await cdrag(hp, { x: hp.x - 680 * fitNow, y: hp.y - 200 * fitNow });
const applied = (await cstate()).draft;
await cr.keyboard.press("Enter");
await cframes();
st = await cstate();
check("Enter applies the crop", JSON.stringify(st.crop) === JSON.stringify(applied) && st.tool === "select" && (await cr.locator(".crop-layer").count()) === 0, JSON.stringify(st.crop));
const r1 = st.annotations[0];
check("annotations stay over the same content after a crop", Math.abs(r1.x - (rect0.x - applied.x)) < 1e-6 && Math.abs(r1.y - (rect0.y - applied.y)) < 1e-6 && r1.w === rect0.w,
  `(${rect0.x.toFixed(1)},${rect0.y.toFixed(1)}) → (${r1.x.toFixed(1)},${r1.y.toFixed(1)})`);
await cr.screenshot({ path: join(out, "15b-cropped.png") });

// Export uses the crop: with no background it is exactly the crop's size, and the Save button is where it was.
await cr.locator("button.no-background").click();
await cr.waitForFunction((t) => document.querySelector(".toolbar .dim")?.textContent === t, `${applied.w} × ${applied.h}`, { timeout: 5000 }).catch(() => {});
check("the size label shows the crop size", (await sizeText()) === `${applied.w} × ${applied.h}`, await sizeText());
await cr.evaluate(() => { window.__lastExport = null; });
await cr.keyboard.press("Control+s");
await cr.waitForFunction(() => window.__lastExport?.cmd === "save_bytes", null, { timeout: 5000 });
const cropExport = await cr.evaluate(async (pt) => {
  const raw = window.__lastExport.bytes;
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(Object.values(raw));
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0);
  return { size: `${bmp.width}×${bmp.height}`, button: [...g.getImageData(pt.x, pt.y, 1, 1).data] };
}, { x: 200 - applied.x, y: 500 - applied.y });
check("the export has the crop's size", cropExport.size === `${applied.w}×${applied.h}`, cropExport.size);
check("the export shows the cropped content in place", cropExport.button.join() === "10,132,255,255", cropExport.button.join());
await cr.evaluate(() => { window.__lastExport = null; });
await cr.locator("button.primary", { hasText: "Copy" }).click();
await cr.waitForFunction(() => window.__lastExport?.cmd === "copy_rgba", null, { timeout: 5000 });
const copied = await cr.evaluate(() => { const b = window.__lastExport.bytes; return (b.length ?? Object.keys(b).length); });
check("copy uses the crop too", copied === applied.w * applied.h * 4, String(copied));
await cr.locator('.swatch[title="Azure"]').click();
await cframes();

// Undo and redo step through the crop together with the annotations.
await cr.keyboard.press("Control+z");
await cframes();
st = await cstate();
check("undo takes the crop back and the annotation with it", st.crop === null && JSON.stringify(st.annotations[0]) === JSON.stringify(rect0));
await cr.keyboard.press("Control+y");
await cframes();
st = await cstate();
check("redo crops again", JSON.stringify(st.crop) === JSON.stringify(applied) && Math.abs(st.annotations[0].x - r1.x) < 1e-6);

// Auto redact after a crop: the found areas land on the same text.
await cTool("KeyC", "crop");
hp = await handle("nw");
await cdrag(hp, { x: hp.x - 0 * fitNow, y: hp.y - 300 * fitNow });
const textCrop = (await cstate()).draft;
await cr.keyboard.press("Enter");
await cframes();
check("a crop can be changed again", JSON.stringify((await cstate()).crop) === JSON.stringify(textCrop), JSON.stringify(textCrop));
await cr.locator("button", { hasText: "Auto redact" }).click();
await cr.waitForSelector(".review-bar", { timeout: 5000 });
await cr.keyboard.press("Enter");
await cframes();
const reds = (await cstate()).annotations.filter((a) => a.kind === "redact");
// The mock's email hit is at image x 176, y 172, padded by 2 × the size unit of the crop.
const email = reds[0];
const hitPad = 2 * Math.max(1, Math.max(textCrop.w, textCrop.h) / 1000);
check("auto redact hits land on the same text after a crop", !!email && Math.abs(email.x + textCrop.x - (176 - hitPad)) < 0.5 && Math.abs(email.y + textCrop.y - (172 - hitPad)) < 0.5,
  JSON.stringify(email && { x: email.x + textCrop.x, y: email.y + textCrop.y }));
await cr.keyboard.press("Control+z");
await cframes();

// Reset goes back to the whole screenshot (auto-balance is off here), in one undo step.
await cTool("KeyC", "crop");
check("with a crop set, the crop tool offers Reset", (await cr.locator(".toolbar2 button", { hasText: "Reset crop" }).count()) === 1);
await cr.locator(".toolbar2 button", { hasText: "Reset crop" }).click();
await cframes();
st = await cstate();
check("Reset crop goes back to the whole screenshot", st.crop === null && st.tool === "select" && JSON.stringify(st.annotations[0]) === JSON.stringify(rect0));
await cr.keyboard.press("Control+z");
await cframes();
check("undo brings the reset crop back", JSON.stringify((await cstate()).crop) === JSON.stringify(textCrop));

// Ctrl+Z while cropping leaves the crop tool and undoes the last change.
await cTool("KeyC", "crop");
await cr.keyboard.press("Control+z");
await cframes();
st = await cstate();
check("Ctrl+Z while cropping leaves the tool and undoes", st.tool === "select" && st.draft === null && JSON.stringify(st.crop) === JSON.stringify(applied), JSON.stringify(st.crop));

// The crop is saved with the history entry.
await cr.locator("button", { hasText: "History" }).first().click();
await cr.locator(".history-item").first().click();
await cr.waitForFunction(() => window.__scs.annotations.some((a) => a.id === "h1"), null, { timeout: 5000 });
check("opening another image starts uncropped", (await cstate()).crop === null);
await cTool("KeyC", "crop");
hp = await handle("se");
await cdrag(hp, { x: hp.x - 280 * fitNow, y: hp.y - 200 * fitNow });
const histCrop = (await cstate()).draft;
await cr.keyboard.press("Enter");
await cframes();
const h1x = (await cstate()).annotations.find((a) => a.id === "h1").x1;
await cr.waitForTimeout(1100);
await cr.locator("button", { hasText: "History" }).first().click();
await cr.locator(".history-item").first().click();
await cr.waitForFunction(() => window.__scs.history.past.length === 0, null, { timeout: 5000 });
await cframes();
st = await cstate();
check("the crop is saved with the history entry", JSON.stringify(st.crop) === JSON.stringify(histCrop), JSON.stringify(st.crop));
check("its annotations come back relative to the crop", st.annotations.find((a) => a.id === "h1")?.x1 === h1x);
await cr.close();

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
