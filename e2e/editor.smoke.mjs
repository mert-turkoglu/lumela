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
  if (localStorage.getItem("scs.settings.v1")) return; // a restart keeps what was saved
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
// Redact (cover the email row)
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
check("a redaction drawn by hand is a solid box by default", (await redactions())[0]?.mode === "solid", JSON.stringify((await redactions()).map((a) => a.mode)));

// The saved file, not just the preview: under each redaction, drawn by hand or found, there is only the solid colour.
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
}, { pad: PAD, rects: [(await redactions())[0], ...added] });
check("export has the expected size", exported.width === LW && exported.height === LH, `${exported.width}×${exported.height}`);
check(
  "exported PNG has only the solid colour under each redaction",
  exported.colours.length === 5 && exported.colours.every((c) => c.length === 1 && c[0] === "17,17,17,255"),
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

// Resize handles: every kind but arrows gets the transformer, and dragging an anchor resizes it.
const rz = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
rz.on("pageerror", (e) => errors.push(String(e)));
await rz.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, autoBackground: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0,
  }));
});
await rz.goto(url);
await rz.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
await rz.waitForTimeout(300);
const rbox = await rz.locator(".annotation-layer").boundingBox();
const rfit = rbox.width / LW;
const rat = (x, y) => ({ x: rbox.x + ((PAD + x) / LW) * rbox.width, y: rbox.y + ((PAD + y) / LH) * rbox.height });
const rframes = () => rz.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const rTool = async (key, tool) => {
  await rz.keyboard.press(key);
  await rz.waitForFunction((t) => window.__scs?.tool === t, tool, { timeout: 5000 });
  await rframes();
};
const rdrag = async (a, b) => {
  await rz.mouse.move(a.x, a.y);
  await rz.mouse.down();
  await rz.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await rz.mouse.move(b.x, b.y, { steps: 4 });
  await rz.mouse.up();
  await rframes();
};
const annById = (id) => rz.evaluate((id) => window.__scs.annotations.find((a) => a.id === id), id);
/** Visible anchors of the transformer, by name, in page coordinates. */
const anchors = () => rz.evaluate(() => {
  const out = {};
  const tr = window.__scsStage.findOne("Transformer");
  if (!tr || tr.nodes().length === 0) return out;
  for (const a of tr.find("._anchor")) if (a.isVisible()) out[a.name().split(" ")[0]] = a.getAbsolutePosition();
  return out;
}).then((m) => Object.fromEntries(Object.entries(m).map(([k, p]) => [k, { x: rbox.x + p.x, y: rbox.y + p.y }])));
const selectAt = async (x, y, id) => {
  const p = rat(x, y);
  await rz.mouse.click(p.x, p.y);
  return rz.waitForFunction((id) => window.__scs.selected.length === 1 && window.__scs.selected[0] === id, id, { timeout: 5000 }).then(() => true, () => false);
};
const lastId = () => rz.evaluate(() => window.__scs.annotations.at(-1).id);
/** Drags the named anchor by (dx, dy) image pixels; false when there is no such handle. */
const dragAnchor = async (name, dx, dy) => {
  const p = (await anchors())[name];
  if (!p) return false;
  await rdrag(p, { x: p.x + dx * rfit, y: p.y + dy * rfit });
  return true;
};

// Draw one of each.
await rTool("Digit4", "shape");
await rdrag(rat(100, 450), rat(300, 550));
const rectId = await lastId();
await rTool("Digit3", "redact");
await rdrag(rat(700, 450), rat(900, 520));
const redId = await lastId();
await rTool("Digit5", "step");
const sp5 = rat(1100, 600);
await rz.mouse.click(sp5.x, sp5.y);
await rframes();
const stepId = await lastId();
await rTool("Digit1", "arrow");
await rdrag(rat(500, 650), rat(650, 720));
const arrowId = await lastId();
await rTool("KeyV", "select");

check("a selected rectangle shows 8 resize handles", (await selectAt(100, 500, rectId)) && Object.keys(await anchors()).length === 8, JSON.stringify(Object.keys(await anchors())));
let ra = await annById(rectId);
const resized = await dragAnchor("bottom-right", 60, 40);
ra = await annById(rectId);
check("dragging the corner resizes the rectangle", resized && Math.abs(ra.w - 260) < 4 && Math.abs(ra.h - 140) < 4 && Math.abs(ra.x - 100) < 2, `${ra.x.toFixed(1)},${ra.y.toFixed(1)} ${ra.w.toFixed(1)}×${ra.h.toFixed(1)}`);
// The handles survive the re-render after a resize, so a second resize works too.
check("handles are still there after a resize", Object.keys(await anchors()).length === 8);
const second = await dragAnchor("middle-left", -50, 0);
ra = await annById(rectId);
check("a second resize from the left edge", second && Math.abs(ra.x - 50) < 4 && Math.abs(ra.w - 310) < 5, `${ra.x.toFixed(1)} ${ra.w.toFixed(1)}`);
await rz.keyboard.press("Control+z");
await rframes();
ra = await annById(rectId);
check("undo takes back one resize", Math.abs(ra.w - 260) < 4, ra.w.toFixed(1));

check("a selected redaction shows resize handles", (await selectAt(800, 485, redId)) && Object.keys(await anchors()).length === 8);
const taller = await dragAnchor("bottom-center", 0, 30);
ra = await annById(redId);
check("dragging the bottom edge makes the redaction taller", taller && Math.abs(ra.h - 100) < 4 && Math.abs(ra.w - 200) < 2, `${ra.w.toFixed(1)}×${ra.h.toFixed(1)}`);

check("a selected step marker shows 4 corner handles", (await selectAt(1100, 600, stepId)) && Object.keys(await anchors()).length === 4, JSON.stringify(Object.keys(await anchors())));
const stepBefore = await annById(stepId);
await dragAnchor("bottom-right", 20, 20);
ra = await annById(stepId);
check("dragging a corner makes the step marker bigger", ra.size > stepBefore.size + 5, `${stepBefore.size.toFixed(1)} → ${ra.size.toFixed(1)}`);

check("arrows have end handles instead of a resize box", (await selectAt(575, 685, arrowId)) && Object.keys(await anchors()).length === 0);
await rz.screenshot({ path: join(out, "14-resize-handles.png") });
await rz.close();

// Pen and highlighter: draw, select, recolour, move, resize, undo, delete, export and history.
const pn = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
pn.on("pageerror", (e) => errors.push(String(e)));
await pn.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, autoBackground: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0,
  }));
});
await pn.goto(url);
await pn.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
await pn.waitForTimeout(300);
const pbox = await pn.locator(".annotation-layer").boundingBox();
const fit = pbox.width / LW;
const pat = (x, y) => ({ x: pbox.x + ((PAD + x) / LW) * pbox.width, y: pbox.y + ((PAD + y) / LH) * pbox.height });
const pframes = () => pn.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const pTool = async (key, tool) => {
  await pn.keyboard.press(key);
  await pn.waitForFunction((t) => window.__scs?.tool === t, tool, { timeout: 5000 });
  await pframes();
};
const pens = () => pn.evaluate(() => window.__scs.annotations.filter((a) => a.kind === "pen"));
/** Presses at the first point, moves through the rest with `steps` moves each, releases. */
const stroke = async (pts, steps = 12) => {
  const [first, ...rest] = pts.map(([x, y]) => pat(x, y));
  await pn.mouse.move(first.x, first.y);
  await pn.mouse.down();
  for (const q of rest) await pn.mouse.move(q.x, q.y, { steps });
  await pn.mouse.up();
  await pframes();
};
const UNIT = 1.28; // beautify.unit for the 1280×800 fake screenshot

await pTool("Digit6", "pen");
check("6 picks the pen tool", (await pn.evaluate(() => window.__scs.tool)) === "pen");
check("pen tool shows Pen and Highlighter", (await pn.locator(".toolbar2 .segmented button", { hasText: /^Highlighter$/ }).count()) === 1);
// A zigzag, then a slow tail of 60 tiny moves over 20 px that thinning should mostly drop.
await stroke([[300, 650], [400, 700], [500, 650], [600, 700], [620, 700]], 15);
let [p1] = await pens();
check("drawing with the pen adds a stroke", (await pens()).length === 1 && !p1.highlighter, JSON.stringify(p1 && { ...p1, points: p1.points.length }));
check("the stroke has the pen colour and width", p1?.color === "#ff3b30" && Math.abs(p1.width - 4 * UNIT) < 1e-6, `${p1?.color} ${p1?.width}`);
const xs = p1.points.filter((_, i) => i % 2 === 0), ys = p1.points.filter((_, i) => i % 2 === 1);
check("the stroke follows the pointer in image pixels",
  Math.abs(Math.min(...xs) - 300) < 3 && Math.abs(Math.max(...xs) - 620) < 3 && Math.abs(Math.min(...ys) - 650) < 3 && Math.abs(Math.max(...ys) - 700) < 3,
  `x ${Math.min(...xs).toFixed(1)}–${Math.max(...xs).toFixed(1)}, y ${Math.min(...ys).toFixed(1)}–${Math.max(...ys).toFixed(1)}`);
const minGap = Math.min(...xs.slice(1).map((x, i) => Math.hypot(x - xs[i], ys[i + 1] - ys[i])));
check("points closer than 2 screen px are skipped", minGap >= 2 / fit - 1e-6, `smallest gap ${minGap.toFixed(2)} px, limit ${(2 / fit).toFixed(2)}`);
await stroke([[300, 740], [320, 740]], 60);
const tail = (await pens())[1];
check("a slow stroke keeps few points", tail && tail.points.length / 2 <= 20 / (2 / fit) + 2, `${tail?.points.length / 2} points`);
await pn.keyboard.press("Control+z");
await pframes();
check("undo removes the last stroke", (await pens()).length === 1);
// A click without moving is not a stroke.
const dot = pat(900, 650);
await pn.mouse.click(dot.x, dot.y);
await pframes();
check("a click without dragging adds nothing", (await pens()).length === 1);

// Select by clicking on the stroke, recolour it.
await pTool("KeyV", "select");
const onStroke = pat(p1.points[0], p1.points[1]);
await pn.mouse.click(onStroke.x, onStroke.y);
const penSelected = await pn.waitForFunction((id) => window.__scs.selected.length === 1 && window.__scs.selected[0] === id, p1.id, { timeout: 5000 })
  .then(() => true, () => false);
check("clicking a stroke selects it", penSelected);
check("a selected stroke shows the pen options", (await pn.locator(".toolbar2 .segmented button.active", { hasText: /^Pen$/ }).count()) === 1);
await pn.locator('.colors .dot[title="#0a84ff"]').first().click();
await pframes();
[p1] = await pens();
check("recolouring the selected stroke", p1.color === "#0a84ff");

// Move it by dragging.
// From a point inside the stroke: its first point is the box's corner, where the resize handle sits.
const beforeMove = p1.points;
const mi = 2 * Math.floor(beforeMove.length / 8);
const from = pat(beforeMove[mi], beforeMove[mi + 1]), to = pat(beforeMove[mi] + 50, beforeMove[mi + 1] - 40);
await pn.mouse.move(from.x, from.y);
await pn.mouse.down();
await pn.mouse.move(to.x, to.y, { steps: 8 });
await pn.mouse.up();
await pframes();
[p1] = await pens();
const moved = p1.points.map((v, i) => v - beforeMove[i]);
check("dragging moves every point", moved.every((d, i) => Math.abs(d - (i % 2 ? -40 : 50)) < 2), JSON.stringify(moved.slice(0, 4).map((d) => d.toFixed(1))));

// Resize with the transformer's bottom-right anchor: the points scale away from the top-left.
const anchor = await pn.evaluate(() => {
  const a = window.__scsStage.findOne(".bottom-right");
  const tl = window.__scsStage.findOne(".top-left");
  return a && tl ? { br: a.getAbsolutePosition(), tl: tl.getAbsolutePosition() } : null;
});
check("a selected stroke has resize handles", !!anchor);
const beforeResize = p1.points;
const b0 = { x: Math.min(...beforeResize.filter((_, i) => i % 2 === 0)), w: Math.max(...beforeResize.filter((_, i) => i % 2 === 0)) - Math.min(...beforeResize.filter((_, i) => i % 2 === 0)) };
await pn.mouse.move(pbox.x + anchor.br.x, pbox.y + anchor.br.y);
await pn.mouse.down();
await pn.mouse.move(pbox.x + anchor.br.x + 120 * fit, pbox.y + anchor.br.y + 30 * fit, { steps: 8 });
await pn.mouse.up();
await pframes();
[p1] = await pens();
const rx = p1.points.filter((_, i) => i % 2 === 0);
const w1 = Math.max(...rx) - Math.min(...rx);
check("resizing scales the stroke", w1 > b0.w + 80 && Math.abs(Math.min(...rx) - b0.x) < 3, `width ${b0.w.toFixed(1)} → ${w1.toFixed(1)}, left ${b0.x.toFixed(1)} → ${Math.min(...rx).toFixed(1)}`);
check("resizing keeps the line width", Math.abs(p1.width - 4 * UNIT) < 1e-6, String(p1.width));
await pn.keyboard.press("Control+z");
await pframes();
check("undo brings back the size before resizing", JSON.stringify((await pens())[0].points) === JSON.stringify(beforeResize));
await pn.keyboard.press("Delete");
await pframes();
check("delete removes the stroke", (await pens()).length === 0);
await pn.keyboard.press("Control+z");
await pframes();
check("undo brings the deleted stroke back", (await pens()).length === 1);

// Highlighter: its own colour and width, translucent over the screenshot.
await pTool("Digit6", "pen");
await pn.locator(".toolbar2 .segmented button", { hasText: /^Highlighter$/ }).click();
await stroke([[110, 182], [400, 182]], 20);
const hl = (await pens()).find((a) => a.highlighter);
check("the highlighter draws a highlighter stroke", !!hl && hl.color === "#ffcc00" && Math.abs(hl.width - 20 * UNIT) < 1e-6, JSON.stringify(hl && { color: hl.color, width: hl.width }));
check("the pen remembers highlighter mode", await pn.evaluate(() => JSON.parse(localStorage.getItem("scs.settings.v1")).state.tools.penMode === "highlighter"));
await pn.screenshot({ path: join(out, "13-pen-and-highlighter.png") });

// The saved image has the strokes: solid pen colour on the line, a see-through yellow on white.
const penNow = (await pens()).find((a) => !a.highlighter);
await pn.evaluate(() => { window.__lastExport = null; });
await pn.keyboard.press("Control+s");
await pn.waitForFunction(() => window.__lastExport?.cmd === "save_bytes", null, { timeout: 5000 });
const [penPx, hlPx] = await pn.evaluate(async ({ pad, pts }) => {
  const raw = window.__lastExport.bytes;
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(Object.values(raw));
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0);
  return pts.map(([x, y]) => [...g.getImageData(Math.round(pad + x), Math.round(pad + y), 1, 1).data]);
}, { pad: PAD, pts: [[penNow.points[mi], penNow.points[mi + 1]], [392, 182]] });
check("export draws the pen stroke in its colour", Math.abs(penPx[0] - 10) < 30 && Math.abs(penPx[1] - 132) < 30 && penPx[2] > 220, JSON.stringify(penPx));
// #ffcc00 at 40% over white is about (255, 235, 153): yellow, but not the solid colour.
check("export draws the highlighter see-through", hlPx[0] > 245 && Math.abs(hlPx[1] - 235) < 12 && Math.abs(hlPx[2] - 153) < 20, JSON.stringify(hlPx));

// Switching a selected highlighter stroke to the pen: it takes the pen's current colour (blue since the recolour) and width.
await pTool("KeyV", "select");
const onHl = pat(hl.points[0] + 40, hl.points[1]);
await pn.mouse.click(onHl.x, onHl.y);
await pn.waitForFunction((id) => window.__scs.selected[0] === id, hl.id, { timeout: 5000 }).catch(() => {});
await pn.locator(".toolbar2 .segmented button", { hasText: /^Pen$/ }).click();
await pframes();
const switched = (await pens()).find((a) => a.id === hl.id);
check("a highlighter stroke can be switched to the pen", switched && !switched.highlighter && switched.color === "#0a84ff" && Math.abs(switched.width - 4 * UNIT) < 1e-6,
  JSON.stringify(switched && { h: switched.highlighter, c: switched.color, w: switched.width }));

// Saved with the history entry: reopen it and the stroke is still there.
await pn.locator("button", { hasText: "History" }).first().click();
await pn.locator(".history-item").first().click();
await pn.waitForFunction(() => window.__scs.annotations.some((a) => a.id === "h1"), null, { timeout: 5000 });
await pTool("Digit6", "pen");
await stroke([[200, 400], [260, 430], [320, 400]], 10);
const histPen = (await pens()).at(-1);
await pn.waitForTimeout(1100); // the editor saves its state 800 ms after the last change
await pn.evaluate(() => window.__scs.annotations.length);
await pn.locator("button", { hasText: "History" }).first().click();
await pn.locator(".history-item").first().click();
await pn.waitForFunction(() => window.__scs.history.past.length === 0, null, { timeout: 5000 });
await pframes();
const reopened = (await pens()).find((a) => a.id === histPen?.id);
check("a stroke is saved with the history entry", !!reopened && JSON.stringify(reopened.points) === JSON.stringify(histPen.points));
await pn.close();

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

// Pin: the editor sends the rendered result to a pin window, which moves, resizes, fades and closes.
const pe = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
const peLogs = [];
pe.on("pageerror", (e) => errors.push(String(e)));
pe.on("console", (m) => peLogs.push(m.text()));
await pe.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, autoBackground: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0,
  }));
});
await pe.goto(url);
await pe.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
const pinButton = pe.locator(".toolbar button", { hasText: /^Pin$/ });
check("the editor has a Pin button", (await pinButton.count()) === 1 && (await pinButton.isEnabled()));
await pinButton.click();
await pe.waitForFunction(() => window.__lastExport?.cmd === "pin_image", null, { timeout: 5000 });
const pinLog = peLogs.find((l) => l.includes("[mock] pin_image"));
check("Pin sends the rendered result's pixels", pinLog?.endsWith(String(LW * LH * 4)), pinLog);
check("Pin says how to close it", (await pe.locator(".toast").textContent()).includes("Pinned on top"));
const pinsBefore = peLogs.filter((l) => l.includes("[mock] pin_image")).length;
await pe.keyboard.press("Control+p");
await pe.waitForTimeout(300);
check("Ctrl+P pins too, and several pins can be open", peLogs.filter((l) => l.includes("[mock] pin_image")).length === pinsBefore + 1);
await pe.locator("button", { hasText: "Auto redact" }).click();
await pe.waitForSelector(".review-bar", { timeout: 5000 });
check("pinning waits for the auto redact check", await pinButton.isDisabled());
await pe.keyboard.press("Escape");
await pe.close();

const pw = await browser.newPage({ viewport: { width: 480, height: 300 }, screen: { width: 1920, height: 1080 }, locale: "en-US" });
const pwLogs = [];
pw.on("pageerror", (e) => errors.push(String(e)));
pw.on("console", (m) => pwLogs.push(m.text()));
await pw.goto(url + "?view=pin&label=pin-1");
await pw.waitForFunction(() => document.querySelector(".pin canvas")?.width === 1280, null, { timeout: 15000 });
await pw.waitForTimeout(200);
check("the pin draws the pinned pixels", await pw.evaluate(() => {
  const c = document.querySelector(".pin canvas");
  // The fake screenshot's blue Save button.
  return [...c.getContext("2d").getImageData(200, 500, 1, 1).data].join() === "10,132,255,255";
}));
check("the pin shows its window once drawn", pwLogs.some((l) => l.includes("[mock] plugin:window|show")));
check("the pin page is transparent around the image", await pw.evaluate(() => getComputedStyle(document.body).backgroundColor === "rgba(0, 0, 0, 0)"));
const pinSizes = () => pwLogs.filter((l) => l.includes("plugin:window|set_size")).map((l) => {
  const a = JSON.parse(l.slice(l.indexOf("{")));
  const v = a.value?.Logical ?? a.value ?? a.size?.Logical ?? a.size;
  return { w: v.width, h: v.height };
});
await pw.mouse.move(240, 150);
await pw.mouse.wheel(0, -120);
await pw.waitForTimeout(150);
let sizes = pinSizes();
check("scrolling up makes the pin bigger, keeping the image's ratio", sizes.length === 1 && sizes[0].w > 480 && Math.abs(sizes[0].w / sizes[0].h - 1.6) < 0.02, JSON.stringify(sizes));
await pw.mouse.wheel(0, 240);
await pw.waitForTimeout(150);
sizes = pinSizes();
check("scrolling down makes it smaller", sizes.length === 2 && sizes[1].w < sizes[0].w, JSON.stringify(sizes));
const pinOpacity = () => pw.evaluate(() => getComputedStyle(document.querySelector(".pin")).opacity);
await pw.keyboard.press("Minus");
await pw.keyboard.press("Minus");
check("- lowers the opacity", (await pinOpacity()) === "0.8" && (await pw.locator(".pin-opacity").textContent()) === "80%", await pinOpacity());
await pw.keyboard.press("Digit5");
check("5 sets 50% opacity", (await pinOpacity()) === "0.5");
await pw.keyboard.press("Equal");
check("+ raises it", (await pinOpacity()) === "0.6");
await pw.keyboard.press("Digit0");
check("0 makes it opaque again", (await pinOpacity()) === "1");
await pw.mouse.move(240, 150);
await pw.mouse.down();
await pw.mouse.up();
check("pressing on the pin starts moving the window", pwLogs.some((l) => l.includes("[mock] plugin:window|start_dragging")));
check("the controls show on hover", (await pw.locator(".pin-controls").evaluate((e) => getComputedStyle(e).opacity)) === "1");
await pw.screenshot({ path: join(out, "17-pin.png") });
await pw.mouse.dblclick(240, 150);
await pw.waitForTimeout(150);
check("double-click opens the pin in the editor", pwLogs.some((l) => l.includes('[mock] pin_open_in_editor {"label":"pin-1"}')));
await pw.keyboard.press("Escape");
await pw.waitForTimeout(150);
check("Esc closes the pin", pwLogs.some((l) => l.includes('[mock] pin_close {"label":"pin-1"}')));
const closes = pwLogs.filter((l) => l.includes("pin_close")).length;
await pw.locator('.pin-controls button[aria-label="Close (Esc)"]').click();
await pw.waitForTimeout(150);
check("the close button closes it", pwLogs.filter((l) => l.includes("pin_close")).length === closes + 1);
await pw.close();

// Export formats: WebP and JPEG with a quality setting, through Save and Save As.
const ex = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
ex.on("pageerror", (e) => errors.push(String(e)));
await ex.addInitScript(() => {
  if (!localStorage.getItem("scs.settings.v1")) {
    localStorage.setItem("scs.settings.v1", JSON.stringify({ state: { beautify: { autoBalance: false, padding: 10, inset: 0, ratio: "auto" } }, version: 0 }));
  }
});
await ex.goto(url);
await ex.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
const setExportPrefs = (p, patch) => p.evaluate((patch) => {
  const raw = JSON.parse(localStorage.getItem("scs.settings.v1"));
  raw.state.prefs = { ...raw.state.prefs, ...patch };
  localStorage.setItem("scs.settings.v1", JSON.stringify(raw));
  window.dispatchEvent(new StorageEvent("storage", { key: "scs.settings.v1" }));
}, patch);
/** Saves with Ctrl+S (or Save As) and returns what reached save_bytes. */
const exportOnce = async (p, how = "save") => {
  await p.evaluate(() => { window.__lastExport = null; });
  if (how === "save") await p.keyboard.press("Control+s");
  else await p.locator("button", { hasText: "Save as" }).click();
  await p.waitForFunction(() => window.__lastExport?.cmd === "save_bytes", null, { timeout: 5000 });
  return p.evaluate(async () => {
    const { bytes: raw, headers } = window.__lastExport;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(Object.values(raw));
    const ascii = (a, b) => String.fromCharCode(...bytes.subarray(a, b));
    let size = null;
    if (!headers.encode) {
      const bmp = await createImageBitmap(new Blob([bytes]));
      size = `${bmp.width}×${bmp.height}`;
    }
    return { length: bytes.length, riff: ascii(0, 4), webp: ascii(8, 12), jpeg: bytes[0] === 0xff && bytes[1] === 0xd8, png: ascii(1, 4) === "PNG", headers, size };
  });
};
const toast = (p) => p.locator(".toast").textContent();

await setExportPrefs(ex, { format: "webp", quality: 92 });
await ex.waitForTimeout(150);
let r = await exportOnce(ex);
check("Save as WebP sends RIFF….WEBP bytes", r.riff === "RIFF" && r.webp === "WEBP", `${r.riff}…${r.webp}`);
check("WebP is saved with the .webp extension", r.headers.ext === "webp", JSON.stringify(r.headers));
check("WebP export has the full size", r.size === "1440×960", r.size);
check("the toast names the .webp file", (await toast(ex)).endsWith("saved.webp"), await toast(ex));
await setExportPrefs(ex, { quality: 50 });
await ex.waitForTimeout(150);
const webpLow = (await exportOnce(ex)).length;
await setExportPrefs(ex, { quality: 100 });
await ex.waitForTimeout(150);
const webpHigh = (await exportOnce(ex)).length;
check("WebP quality changes the file size", webpLow < webpHigh, `50 → ${webpLow} B, 100 → ${webpHigh} B`);

await setExportPrefs(ex, { format: "jpeg", quality: 50 });
await ex.waitForTimeout(150);
r = await exportOnce(ex);
check("JPEG export sends JPEG bytes as .jpg", r.jpeg && r.headers.ext === "jpg", JSON.stringify(r.headers));
const jpegLow = r.length;
await setExportPrefs(ex, { quality: 100 });
await ex.waitForTimeout(150);
const jpegHigh = (await exportOnce(ex)).length;
check("JPEG quality changes the file size", jpegLow < jpegHigh, `50 → ${jpegLow} B, 100 → ${jpegHigh} B`);
await setExportPrefs(ex, { format: "png" });
await ex.waitForTimeout(150);
r = await exportOnce(ex);
check("PNG is still the default path", r.png && r.headers.ext === "png" && r.headers.compress === "1", JSON.stringify(r.headers));

// Save As: the typed extension decides the format, and the dialog starts on the preferred one.
await setExportPrefs(ex, { format: "webp", quality: 92 });
await ex.waitForTimeout(150);
await ex.evaluate(() => { window.__saveAsPath = "C:\\shots\\from-save-as.webp"; });
r = await exportOnce(ex, "saveAs");
const dialogArgs = await ex.evaluate(() => window.__saveDialog?.options);
check("Save As offers WebP first, with a .webp default name",
  dialogArgs?.filters?.[0]?.name === "WebP" && dialogArgs?.filters?.length === 3 && dialogArgs?.defaultPath === "screenshot.webp", JSON.stringify(dialogArgs));
check("Save As to .webp writes WebP to that path",
  r.riff === "RIFF" && r.webp === "WEBP" && decodeURIComponent(r.headers.path) === "C:\\shots\\from-save-as.webp", JSON.stringify(r.headers));
await ex.evaluate(() => { window.__saveAsPath = "C:\\shots\\typed.jpg"; });
r = await exportOnce(ex, "saveAs");
check("Save As to .jpg writes JPEG even when WebP is preferred", r.jpeg, JSON.stringify(r.headers));
await ex.evaluate(() => { window.__saveAsPath = "C:\\shots\\no-extension"; });
r = await exportOnce(ex, "saveAs");
check("Save As without an extension adds the preferred one",
  decodeURIComponent(r.headers.path) === "C:\\shots\\no-extension.webp" && r.webp === "WEBP", JSON.stringify(r.headers));
await ex.evaluate(() => { window.__saveAsPath = null; window.__lastExport = null; });
await ex.locator("button", { hasText: "Save as" }).click();
await ex.waitForTimeout(300);
check("cancelling Save As saves nothing", await ex.evaluate(() => window.__lastExport === null));
await ex.close();

// A webview without a WebP encoder (WKWebView, WebKitGTK) returns PNG from toBlob: the pixels go to Rust instead.
const wk = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "en-US" });
wk.on("pageerror", (e) => errors.push(String(e)));
await wk.addInitScript(() => {
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, padding: 10, inset: 0, ratio: "auto" }, prefs: { format: "webp", quality: 70 } }, version: 0,
  }));
  const toBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
    return toBlob.call(this, cb, type === "image/webp" ? "image/png" : type, q);
  };
});
await wk.goto(url);
await wk.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
r = await exportOnce(wk);
check("without WebP in the webview, RGBA pixels go to Rust to encode",
  r.headers.encode === "webp" && r.headers.width === "1440" && r.headers.height === "960" && r.length === 1440 * 960 * 4,
  JSON.stringify({ ...r.headers, length: r.length }));
check("the Rust fallback gets the chosen quality and extension", r.headers.quality === "70" && r.headers.ext === "webp");
await wk.close();

// German: picked up from the system language, and selectable in Settings.
const dePage = await browser.newPage({ viewport: { width: 1500, height: 950 }, locale: "de-DE" });
dePage.on("pageerror", (e) => errors.push(String(e)));
await dePage.goto(url);
await dePage.waitForSelector(".annotation-layer canvas", { timeout: 15000 });
const deText = await dePage.locator(".toolbar").first().innerText();
check("a German system shows the editor in German", ["Bereich", "Speichern", "Verlauf", "Einstellungen"].every((w) => deText.includes(w)), deText.replace(/\s+/g, " ").slice(0, 120));
check("…the tools too", (await dePage.locator("button", { hasText: "Automatisch schwärzen" }).count()) === 1);
await dePage.screenshot({ path: join(out, "18-german.png") });
await dePage.goto(url + "?view=settings");
await dePage.waitForSelector("select", { timeout: 15000 });
const langSelect = dePage.locator("select").first();
check("Settings lists Deutsch", (await langSelect.locator("option").allTextContents()).includes("Deutsch"));
check("Settings is in German", (await dePage.locator("body").innerText()).includes("Allgemein"));
await langSelect.selectOption("en");
await dePage.waitForTimeout(200);
check("switching to English applies at once", (await dePage.locator("body").innerText()).includes("General"));
await langSelect.selectOption("de");
await dePage.waitForTimeout(200);
check("and back to German", (await dePage.locator("body").innerText()).includes("Allgemein"));
await dePage.close();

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
const spLogs = [];
sp.on("pageerror", (e) => errors.push(String(e)));
sp.on("console", (m) => spLogs.push(m.text()));
await sp.goto(url + "?view=settings");
for (const tab of ["General", "Shortcuts", "Export", "Watermark", "Text recognition"]) {
  await sp.locator("nav button", { hasText: tab }).click();
  await sp.waitForSelector(".settings-body > *");
  await sp.screenshot({ path: join(out, `9-settings-${tab}.png`) });
}
check("settings tabs render without errors", errors.length === 0, errors.join(" | "));

// History size: 200 by default, a lower choice is sent to the backend, hidden while history is off.
await sp.locator("nav button", { hasText: "General" }).click();
const historySize = sp.locator("label.field", { hasText: "History size" }).locator("select");
await historySize.waitFor({ timeout: 5000 });
check("history keeps 200 screenshots by default", (await historySize.inputValue()) === "200", await historySize.inputValue());
const sizeOptions = await historySize.locator("option").evaluateAll((os) => os.map((o) => o.value).join(","));
check("history size offers 20, 50, 100, 200 and 500", sizeOptions === "20,50,100,200,500", sizeOptions);
check("history size options read as a count", (await historySize.locator("option:checked").textContent()) === "Last 200 screenshots");
await historySize.selectOption("50");
await sp.waitForTimeout(100);
const lastSettings = () => {
  const l = spLogs.filter((x) => x.includes("[mock] set_app_settings")).at(-1);
  return l ? JSON.parse(l.slice(l.indexOf("{"))) : null;
};
check("lowering the history size saves it", lastSettings()?.historyLimit === 50, JSON.stringify(lastSettings()));
check("changing the size keeps the other settings", lastSettings()?.keepHistory === true && lastSettings()?.hideEditorWhileCapturing === true);
const keepHistory = sp.locator("label.toggle", { hasText: "Keep screenshots in history" }).locator("input");
await keepHistory.uncheck();
check("history size is hidden while history is off", (await historySize.count()) === 0);
await keepHistory.check();
check("history size comes back with the chosen value", (await historySize.inputValue()) === "50");
await historySize.selectOption("500");
await sp.waitForTimeout(100);
check("raising the history size saves it", lastSettings()?.historyLimit === 500);

// Clear history asks first, in the app's own dialog; Esc and Cancel delete nothing.
const clears = () => spLogs.filter((l) => l.includes("[mock] history_clear")).length;
const confirmClear = sp.locator('[role="alertdialog"][aria-labelledby="clear-history-title"]');
await sp.locator("button.clear-history").click();
check("clear history asks for confirmation", await confirmClear.isVisible());
check("the confirmation says it cannot be undone", (await confirmClear.textContent()).includes("cannot be undone"));
await sp.keyboard.press("Escape");
check("Esc closes the confirmation without clearing", (await confirmClear.count()) === 0 && clears() === 0);
await sp.locator("button.clear-history").click();
await confirmClear.getByRole("button", { name: "Cancel" }).click();
check("Cancel closes the confirmation without clearing", (await confirmClear.count()) === 0 && clears() === 0);
await sp.locator("button.clear-history").click();
await sp.screenshot({ path: join(out, "9-settings-clear-history.png") });
await confirmClear.getByRole("button", { name: "Clear history" }).click();
await sp.waitForFunction(() => document.body.textContent.includes("screenshot(s) deleted"), null, { timeout: 5000 });
check("confirming clears the history once", clears() === 1 && (await confirmClear.count()) === 0);
check("clearing reports how many were deleted", (await sp.getByText("1 screenshot(s) deleted").count()) === 1);

// Export format: WebP is offered, and the quality slider shows for JPEG and WebP only.
await sp.locator("nav button", { hasText: "Export" }).click();
const formatSelect = sp.locator("label.field", { hasText: "Format" }).locator("select");
const formatOptions = await formatSelect.locator("option").evaluateAll((os) => os.map((o) => o.textContent).join(","));
check("export formats are PNG, JPEG and WebP", formatOptions === "PNG,JPEG,WebP", formatOptions);
const qualitySlider = sp.locator(".slider", { has: sp.locator("span", { hasText: /^Quality$/ }) });
check("no quality slider for PNG", (await formatSelect.inputValue()) === "png" && (await qualitySlider.count()) === 0);
await formatSelect.selectOption("webp");
const qualityNumber = qualitySlider.locator('input[type="number"]');
check("WebP shows the quality slider at 92", (await qualitySlider.count()) === 1 && (await qualityNumber.inputValue()) === "92");
await qualityNumber.fill("70");
const savedExport = () => sp.evaluate(() => {
  const p = JSON.parse(localStorage.getItem("scs.settings.v1")).state.prefs;
  return { format: p.format, quality: p.quality };
});
check("format and quality are saved", JSON.stringify(await savedExport()) === '{"format":"webp","quality":70}', JSON.stringify(await savedExport()));
await qualityNumber.fill("20");
check("quality stays at 50 or more", (await savedExport()).quality === 50, JSON.stringify(await savedExport()));
await formatSelect.selectOption("jpeg");
check("JPEG shows the quality slider too", (await qualitySlider.count()) === 1);
await sp.screenshot({ path: join(out, "9-settings-export-quality.png") });
await formatSelect.selectOption("png");
check("PNG hides the quality slider again", (await qualitySlider.count()) === 0);

// Auto redaction settings: solid by default, the IBAN category, and the choice is saved.
await sp.locator("nav button", { hasText: "Text recognition" }).click();
const coverWith = sp.locator("label.field", { hasText: "Cover with" }).locator("select");
check("auto redact covers with solid boxes by default", (await coverWith.inputValue()) === "solid");
check("IBAN category can be turned on and off", (await sp.getByText("Bank account numbers (IBAN)").count()) === 1);
// National ID numbers are on by default, and the choice is saved.
const nationalIdToggle = sp.locator("label.toggle", { hasText: "National ID numbers" }).locator("input");
check("national ID numbers are on by default", (await nationalIdToggle.count()) === 1 && (await nationalIdToggle.isChecked()));
await nationalIdToggle.uncheck();
const savedNationalIds = await sp.evaluate(() => JSON.parse(localStorage.getItem("scs.settings.v1")).state.prefs.autoRedact.nationalIds);
check("national ID numbers can be turned off and the choice is saved", savedNationalIds === false, String(savedNationalIds));
await nationalIdToggle.check();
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
const savedTool = await sp.evaluate(() => JSON.parse(localStorage.getItem("scs.settings.v1")).state.tools.redactMode);
check("the redact tool keeps its own style", savedTool === "solid", savedTool);

// Start again: presets are still there.
await page.reload();
await page.waitForSelector(".preset button", { timeout: 5000 }).catch(() => {});
check("presets are kept after a restart", (await page.locator(".preset button", { hasText: "Blog" }).count()) === 1);

await browser.close();
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? "  — " + r.detail : ""}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
