// Records the README demo (docs/demo.gif) from the real UI (Vite dev server + dev-only mock), on the scene of
// docs-scene.mjs.
//   npm run dev            (in another terminal)
//   node scripts/docs-demo.mjs        (needs ffmpeg on PATH and Rust)
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoScene } from "./docs-scene.mjs";

const url = process.env.APP_URL ?? "http://localhost:1420/";
const out = "docs/demo.gif";
const executablePath = process.env.CHROME_PATH
  ?? (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe"
    : process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome");
const dir = mkdtempSync(join(tmpdir(), "lumela-demo-"));

const browser = await chromium.launch({ executablePath });
const scene = await demoScene(browser);
const page = await browser.newPage({ viewport: { width: 1536, height: 864 }, colorScheme: "dark", locale: "en-US" });
// Start from the raw screenshot: no background, padding, corners or shadow.
await page.addInitScript((s) => {
  window.__scene = s;
  localStorage.setItem("scs.settings.v1", JSON.stringify({
    state: { beautify: { autoBalance: false, padding: 0, radius: 0, shadow: 0, background: { kind: "none" } }, prefs: { language: "en" } },
    version: 0,
  }));
}, scene);
await page.goto(url);
await page.waitForSelector(".annotation-layer canvas");
await page.waitForTimeout(800);
// A headless browser draws no pointer, so the demo gets its own.
await page.evaluate(() => {
  const el = document.createElement("div");
  el.innerHTML = `<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 2v20l5-4.6 3.4 8 3.6-1.6-3.4-7.6H18z" fill="#fff" stroke="#000" stroke-width="1.6"/></svg>`;
  el.style.cssText = "position:fixed;left:0;top:0;z-index:99999;pointer-events:none;transform:translate(640px,420px)";
  document.body.append(el);
  addEventListener("mousemove", (e) => { el.style.transform = `translate(${e.clientX}px,${e.clientY}px)`; }, true);
});

const wait = (ms) => page.waitForTimeout(ms);
let pointer = { x: 640, y: 420 };
const moveTo = async (locator) => {
  const b = await locator.boundingBox();
  const to = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  for (let i = 1; i <= 14; i++) {
    const t = i / 14, e = t * t * (3 - 2 * t);
    await page.mouse.move(pointer.x + (to.x - pointer.x) * e, pointer.y + (to.y - pointer.y) * e);
    await wait(28);
  }
  pointer = to;
  await wait(220);
};
const click = async (locator) => { await moveTo(locator); await page.mouse.down(); await wait(60); await page.mouse.up(); };
const slide = async (label, to, step) => {
  const input = page.locator(".panel label.slider", { hasText: label }).locator('input[type="number"]');
  for (let v = step; v <= to; v += step) { await input.fill(String(v)); await wait(30); }
};

// Frames are taken as fast as the browser gives them, each shown for as long as it took.
const frames = [];
let recording = true;
const recorder = (async () => {
  while (recording) {
    const at = Date.now();
    const file = join(dir, `${String(frames.length).padStart(4, "0")}.png`);
    await page.screenshot({ path: file });
    frames.push({ at, file });
    await wait(Math.max(0, 70 - (Date.now() - at)));
  }
})();

await wait(1500);
// 1. Everything sensitive, in one click, and a look at what was found.
await click(page.locator("button", { hasText: "Auto redact" }));
await page.waitForSelector(".review-bar");
await wait(1500);
await click(page.locator(".review-bar button.primary"));
await page.waitForSelector(".review-bar", { state: "detached" });
// Click on an empty part of the image, so no selection frame stays around the boxes.
const image = await page.locator(".annotation-layer").boundingBox();
pointer = { x: image.x + image.width * 0.7, y: image.y + image.height * 0.92 };
await page.mouse.click(pointer.x, pointer.y);
await wait(1500);
// 2. A background, padding, corners and a shadow.
await click(page.locator(".panel .swatch").nth(1));
await slide("Padding", 10, 1);
await slide("Corners", 14, 2);
await slide("Shadow", 55, 11);
await page.locator(".panel").evaluate(() => document.activeElement?.blur());
await wait(900);
// 3. Copy.
await click(page.locator("header button.primary"));
await wait(2300);

recording = false;
await recorder;
const end = Date.now();
await browser.close();

const list = frames.map((f, i) => `file '${f.file}'\nduration ${(((frames[i + 1]?.at ?? end) - f.at) / 1000).toFixed(3)}`).join("\n");
writeFileSync(join(dir, "frames.txt"), `${list}\nfile '${frames.at(-1).file}'\n`);
const filters = "fps=14,scale=1100:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=224:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle";
const gif = join(dir, "demo.gif");
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(dir, "frames.txt"), "-vf", filters, "-loop", "0", gif]);
copyFileSync(gif, process.env.OUT ?? out);
rmSync(dir, { recursive: true, force: true });
console.log(`demo written to ${process.env.OUT ?? out}: ${frames.length} frames, ${Math.round(statSync(process.env.OUT ?? out).size / 1024)} KB`);
