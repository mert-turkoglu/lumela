// Renders the synthetic screenshots used by the auto redact OCR tests into
// src-tauri/tests/fixtures/redact/, with cases.json saying which pieces of text each one
// must have covered. Every secret here is made up (public example IBANs, test card numbers,
// keys typed by hand), never a real one.
//
// The PNGs are committed, so this only needs running when a case changes:
//   node scripts/redact-fixtures.mjs
// Env: CHROME_PATH (defaults to the usual install for the platform).
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = join(import.meta.dirname, "..", "src-tauri", "tests", "fixtures", "redact");
mkdirSync(out, { recursive: true });
const executablePath = process.env.CHROME_PATH ?? {
  win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
}[process.platform] ?? "/usr/bin/google-chrome";

// Single quotes: these go inside style="…" attributes.
const UI_FONT = `'Segoe UI', 'Helvetica Neue', Arial, sans-serif`;
const MONO_FONT = `Menlo, Consolas, 'DejaVu Sans Mono', monospace`;

/** A settings-page style list of label/value rows. */
const rows = (items, { size = 15, bg = "#ffffff", fg = "#1f2328", label = "#57606a", gap = 1.1, width = 760 } = {}) => `
  <body style="margin:0;background:${bg}">
    <div style="font:${size}px/${gap * 2} ${UI_FONT};color:${fg};padding:${size}px ${size * 1.5}px;width:${width}px">
      ${items.map(([k, v]) => `<div><span style="color:${label}">${k}</span> ${v}</div>`).join("")}
    </div>
  </body>`;

const UI_ROWS = [
  ["Email:", "jane.doe@example.com"],
  ["Card:", "4242 4242 4242 4242"],
  ["Server IP:", "10.24.8.130"],
  ["API key:", "sk-live-9fJ2kXm8QpRt5vXz7aBc"],
  ["IBAN:", "GB82 WEST 1234 5698 7654 32"],
];
const UI_PIECES = [
  ["jane.doe", "email"], ["4242", "credit-card"], ["10.24.8.130", "ip-address"], ["9fJ2", "api-key"],
  ["GB82", "iban"], ["5698", "iban"],
];

const cases = [
  {
    file: "small-text.png",
    about: "Small UI text (11px at 100%)",
    html: rows(UI_ROWS, { size: 11 }),
    pieces: UI_PIECES,
  },
  {
    file: "dark-theme.png",
    about: "Light text on a dark editor theme, monospace, the newer key formats",
    html: `<body style="margin:0;background:#1e1e1e">
      <pre style="font:14px/1.6 ${MONO_FONT};color:#d4d4d4;padding:16px 20px;margin:0;width:820px">` + [
        `<span style="color:#6a9955"># .env (example values)</span>`,
        `<span style="color:#9cdcfe">ANTHROPIC_API_KEY</span>=sk-ant-api03-Qx7Wd2Lm9Rt4Kp8Vb3Nz`,
        `<span style="color:#9cdcfe">HF_TOKEN</span>=hf_Tq8Lm2Xv9Kd4Wp7Rb3Nc6Hz5Jf`,
        `<span style="color:#9cdcfe">NPM_TOKEN</span>=npm_Vb3Nz7Qx2Wd9Lm4Rt8Kp6Hc5`,
        `<span style="color:#9cdcfe">ALERT_EMAIL</span>=ops@example.org`,
        `<span style="color:#9cdcfe">DB_HOST</span>=172.16.4.20`,
      ].join("\n") + `</pre></body>`,
    pieces: [["Qx7Wd2", "api-key"], ["Tq8Lm2", "api-key"], ["Vb3Nz7", "api-key"], ["ops@example", "email"], ["172.16.4.20", "ip-address"]],
  },
  ...[1.25, 1.5, 2].map((scale) => ({
    file: `scale-${Math.round(scale * 100)}.png`,
    about: `UI text on a display scaled to ${scale * 100}%`,
    html: rows(UI_ROWS, { size: 13 }),
    scale,
    pieces: UI_PIECES,
  })),
  {
    file: "cut-off.png",
    about: "Values cut off at the right edge of the capture; what is visible is still enough to recognise",
    // The capture is narrower than the text: the last characters of each value are outside it.
    html: rows([
      ["API key:", "sk-live-9fJ2kXm8QpRt5vXz7aBcQ3Wd"],
      ["Token:", "ghp_Rt5vXz7aBc9fJ2kXm8QpLw4Nd6Hs"],
    ], { size: 15, width: 900 }),
    clip: { width: 300 },
    pieces: [["9fJ2", "api-key"], ["Rt5v", "api-key"]],
  },
  {
    file: "wrapped.png",
    about: "A narrow column where an IBAN and a key wrap onto the next line",
    html: `<body style="margin:0;background:#fff">
      <div style="font:15px/1.5 ${UI_FONT};color:#1f2328;padding:16px 20px;width:250px;word-break:break-all">
        <p style="margin:0 0 12px">Pay to IBAN DE89 3704 0044 0532 0130 00 by Friday.</p>
        <p style="margin:0">Token: a8F3kQ9zTm2Xv7TqB7nP4wRt5YcE6uHs</p>
      </div></body>`,
    pieces: [["DE89", "iban"], ["0532", "iban"], ["a8F3", "api-key"], ["uHs", "api-key"]],
  },
];

const browser = await chromium.launch({ executablePath, headless: true });
for (const c of cases) {
  const page = await browser.newPage({ deviceScaleFactor: c.scale ?? 1, viewport: { width: 1000, height: 400 } });
  await page.setContent(c.html);
  const box = await page.evaluate(() => {
    const el = document.body.firstElementChild;
    const r = el.getBoundingClientRect();
    return { x: 0, y: 0, width: Math.ceil(r.right), height: Math.ceil(r.bottom) };
  });
  await page.screenshot({ path: join(out, c.file), clip: { ...box, ...c.clip } });
  await page.close();
  console.log("wrote", c.file);
}
await browser.close();

writeFileSync(
  join(out, "cases.json"),
  JSON.stringify(cases.map(({ file, about, pieces }) => ({ file, about, pieces: pieces.map(([text, category]) => ({ text, category })) })), null, 2) + "\n",
);
console.log("wrote cases.json");
