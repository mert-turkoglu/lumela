// The screenshot shown in the README demo and pictures: a terminal with made-up secrets. What auto redact covers
// on it is not drawn by hand: the app's own Rust code reads the image and finds the boxes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Drawn at 2x, as a capture on a high-density display is.
const W = 1150, H = 590, SCALE = 2;
const c = (color, text) => `<span style="color:${color}">${text}</span>`;
const prompt = `${c("#a6e3a1", "demo@laptop")} ${c("#89b4fa", "~/shop")} $`;
const lines = [
  `${prompt} cat .env`,
  "NODE_ENV=production",
  "DB_HOST=10.24.8.130",
  "DB_PASSWORD=winter-demo-pass",
  "API_KEY=sk-live-9fJ2kLm8QpRt5vXz1aBc",
  "ALERT_EMAIL=jane.doe@example.com",
  "",
  `${prompt} curl -H "Authorization: Bearer demo-abc123" https://example.com/orders`,
  `{"orders": 12, "status": "ok"}`,
  "",
  `${prompt} psql postgres://shop:made-up-pass@db.example.com/shop`,
  "psql: error: connection timed out",
];
const html = `<body style="margin:0;width:${W}px;height:${H}px;background:#1e1e2e;color:#cdd6f4">
  <div style="display:flex;align-items:center;gap:9px;height:44px;padding:0 18px;background:#313244;font:15px 'Helvetica Neue','Segoe UI',sans-serif">
    ${["#ff5f57", "#febc2e", "#28c840"].map((b) => `<i style="width:14px;height:14px;border-radius:50%;background:${b}"></i>`).join("")}
    <span style="flex:1;text-align:center;padding-right:60px">demo@laptop: ~/shop</span></div>
  <pre style="margin:0;padding:26px 30px;font:20px/1.8 'SF Mono',Monaco,Consolas,'DejaVu Sans Mono',monospace">${lines.join("\n")}</pre></body>`;

/** Draws the scene and returns what src/dev/browserMock.ts needs to show it. */
export async function demoScene(browser) {
  const dir = mkdtempSync(join(tmpdir(), "lumela-scene-"));
  const png = join(dir, "scene.png"), json = join(dir, "found.json");
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: SCALE });
  await page.setContent(html);
  await page.screenshot({ path: png });
  const rgba = await page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
    const g = canvas.getContext("2d");
    g.drawImage(img, 0, 0);
    const data = g.getImageData(0, 0, img.width, img.height).data;
    let out = "";
    for (let i = 0; i < data.length; i += 0x8000) out += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return btoa(out);
  }, `data:image/png;base64,${readFileSync(png).toString("base64")}`);
  await page.close();
  execFileSync("cargo", ["test", "--lib", "writes_what_auto_redact_finds", "--", "--ignored"], {
    cwd: join(import.meta.dirname, "..", "src-tauri"),
    env: { ...process.env, LUMELA_SCENE: png, LUMELA_SCENE_OUT: json },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const found = JSON.parse(readFileSync(json, "utf8"));
  rmSync(dir, { recursive: true, force: true });
  return { width: W * SCALE, height: H * SCALE, rgba, ...found };
}
