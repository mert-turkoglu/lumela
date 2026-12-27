// Renders the synthetic screenshots used by the auto redact OCR tests into
// src-tauri/tests/fixtures/redact/, with cases.json giving, for every secret in each one,
// its category and the pixel boxes it occupies. The test checks those pixels end up under
// a box of that category, however the OCR engine happens to spell the text. Every secret
// here is made up (public example IBANs, test card numbers, keys typed by hand).
//
// The PNGs are committed, so this only needs running when a case changes:
//   node scripts/redact-fixtures.mjs          every case
//   node scripts/redact-fixtures.mjs env-     only the files whose name starts with "env-"
// Env: CHROME_PATH (defaults to the usual install for the platform).
import { chromium } from "playwright-core";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenes } from "./redact-scenes.mjs";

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

/**
 * Marks a secret: the generator records where it is drawn. `knownMisses` maps an engine name
 * (windows, vision, tesseract) to why it still misses this one; the test prints those
 * instead of failing, and still checks every other secret.
 */
const S = (category, text, knownMisses) =>
  `<span data-secret="${category}"${knownMisses ? ` data-known-misses='${JSON.stringify(knownMisses)}'` : ""}>${text}</span>`;
/** Marks text that looks a little like a secret but is not (a date, an order number): no box may land on it. */
const D = (text) => `<span data-decoy>${text}</span>`;
/** Fonts and colours of Windows' own editors and terminals: draw these cases on Windows. */
const WINDOWS_MONO = `Consolas, 'Cascadia Mono', Menlo, monospace`;
/** A .env file: [name, value], a secret value from S() or another setting's from D(). */
const envFile = (items, { size = 14, bg = "#ffffff", fg = "#24292f", name = "#0550ae", font = WINDOWS_MONO, width = 640 } = {}) =>
  `<body style="margin:0;background:${bg}">
      <pre style="font:${size}px/1.5 ${font};color:${fg};padding:14px 18px;margin:0;width:${width}px">`
  + items.map(([k, v]) => `<span style="color:${name}">${k}</span>=${v}`).join("\n") + `</pre></body>`;
const DARK = { bg: "#1f1f1f", fg: "#ce9178", name: "#9cdcfe" };
const ENV = () => [
  ["NODE_ENV", D("production")],
  ["PORT", D("8080")],
  ["DB_PASSWORD", S("api-key", "fake-password-123")],
  ["SECRET_KEY", S("api-key", "not-a-real-secret-42")],
  ["JWT_SECRET", S("api-key", "made-up-value-only")],
  ["LOG_LEVEL", D("debug")],
  ["REDIS_PASSWORD", S("api-key", "Winter2026demo")],
  ["SMTP_PASSWORD", S("api-key", "letmein_please")],
  ["SESSION_SECRET", S("api-key", "keyboard-cat-demo")],
  ["PASSWORD_MIN_LENGTH", D("8")],
  ["AWS_SECRET_ACCESS_KEY", S("api-key", "example-only-not-real")],
  ["ADMIN_TOKEN", S("api-key", "open-sesame-77")],
  ["APP_NAME", D("demo-shop")],
];
const UI_ROWS = [
  ["Email:", S("email", "jane.doe@example.com")],
  ["Card:", S("credit-card", "4242 4242 4242 4242")],
  ["Server IP:", S("ip-address", "10.24.8.130")],
  ["API key:", S("api-key", "sk-live-9fJ2kXm8QpRt5vXz7aBc")],
  ["IBAN:", S("iban", "GB82 WEST 1234 5698 7654 32")],
];

// A terminal `cols` characters wide that breaks lines anywhere, as terminals do.
const terminal = (cols, lines) => `<body style="margin:0;background:#0c0c0c">
  <div style="font:14px/1.4 ${MONO_FONT};color:#cccccc;padding:14px 16px;width:${cols}ch;white-space:pre-wrap;word-break:break-all">` +
  lines.join("\n") + `</div></body>`;

const cases = [
  {
    file: "small-text.png",
    about: "Small UI text (11px at 100%)",
    html: rows(UI_ROWS, { size: 11 }),
  },
  {
    file: "dark-theme.png",
    about: "Light text on a dark editor theme, monospace, the newer key formats",
    html: `<body style="margin:0;background:#1e1e1e">
      <pre style="font:14px/1.6 ${MONO_FONT};color:#d4d4d4;padding:16px 20px;margin:0;width:820px">` + [
        `<span style="color:#6a9955"># .env (example values)</span>`,
        `<span style="color:#9cdcfe">ANTHROPIC_API_KEY</span>=${S("api-key", "sk-ant-api03-Qx7Wd2Lm9Rt4Kp8Vb3Nz")}`,
        `<span style="color:#9cdcfe">HF_TOKEN</span>=${S("api-key", "hf_Tq8Lm2Xv9Kd4Wp7Rb3Nc6Hz5Jf")}`,
        `<span style="color:#9cdcfe">NPM_TOKEN</span>=${S("api-key", "npm_Vb3Nz7Qx2Wd9Lm4Rt8Kp6Hc5")}`,
        `<span style="color:#9cdcfe">ALERT_EMAIL</span>=${S("email", "ops@example.org")}`,
        `<span style="color:#9cdcfe">DB_HOST</span>=${S("ip-address", "172.16.4.20")}`,
      ].join("\n") + `</pre></body>`,
  },
  {
    file: "mixed-theme.png",
    about: "A dark sidebar next to a light page, as in a full-screen capture",
    html: `<body style="margin:0;background:#fff">
      <div style="display:flex;width:900px;font:14px/1.7 ${UI_FONT}">
        <div style="background:#252526;color:#cccccc;padding:16px 20px;width:380px">
          <div>Deploy settings</div>
          <div>Token (made-up provider): ${S("api-key", "acme_live_Wd9Lm4Rt8Kp6Hc5Qx2Vb")}</div>
          <div>Webhook IP: ${S("ip-address", "203.0.113.45")}</div>
        </div>
        <div style="color:#1f2328;padding:16px 20px">
          <div>Billing contact</div>
          <div>Email: ${S("email", "billing@example.net")}</div>
          <div>Card: ${S("credit-card", "5555 5555 5555 4444")}</div>
        </div>
      </div></body>`,
  },
  ...[1.25, 1.5, 2].map((scale) => ({
    file: `scale-${Math.round(scale * 100)}.png`,
    about: `UI text on a display scaled to ${scale * 100}%`,
    html: rows(UI_ROWS, { size: 13 }),
    scale,
  })),
  {
    file: "cut-off.png",
    about: "Values cut off at the right edge of the capture; what is visible is still enough to recognise",
    // The capture is narrower than the text: the last characters of each value are outside it.
    html: rows([
      ["API key:", S("api-key", "sk-live-9fJ2kXm8QpRt5vXz7aBcQ3Wd")],
      ["Token:", S("api-key", "ghp_Rt5vXz7aBc9fJ2kXm8QpLw4Nd6Hs")],
    ], { size: 15, width: 900 }),
    clip: { width: 300 },
  },
  {
    file: "contact-card.png",
    about: "A contact card: phone numbers with a country code or a label, including long groups after the code, and a national ID number, beside dates, an order number, a tracking number, prices, a version and a score that are not secrets",
    html: rows([
      ["Name:", "Jane Doe"],
      ["Mobile:", S("phone", "+44 20 7946 0958")],
      ["Phone:", S("phone", "(212) 555-0142")],
      ["Tel:", S("phone", "0532 123 45 67")],
      ["GSM:", S("phone", "+90 532 123 45 67")],
      ["Office:", S("phone", "+49 30 12345678")],
      ["Cell phone:", S("phone", "+44 7700 900123")],
      ["T.C. Kimlik No:", S("national-id", "10000000146")],
      ["Tracking:", D("12345678901")],
      ["Score:", D("+3 1234 5678")],
      ["Order:", D("#20261130")],
      ["Date:", D("2026-11-30")],
      ["Due:", D("30.11.2026")],
      ["Total:", D("1.234,56 EUR")],
      ["Version:", D("2.14.3")],
    ], { size: 15 }),
  },
  {
    file: "private-key-terminal.png",
    about: "A terminal showing a made-up private key: every body line is covered, the BEGIN and END lines are not",
    // Obviously fake: each line is base64 of a sentence saying so. The header is built in pieces so the source
    // never holds a whole PEM block.
    html: (() => {
      const fake = (i) => Buffer.from(`lumela fake demo key, line ${i}: this is not a real key and opens nothing`).toString("base64");
      const begin = ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" ");
      const end = ["-----END OPENSSH", "PRIVATE KEY-----"].join(" ");
      return `<body style="margin:0;background:#0c0c0c">
      <pre style="font:14px/1.6 ${MONO_FONT};color:#cccccc;padding:16px 20px;margin:0;width:860px">` + [
        `<span style="color:#16c60c">user@demo</span>:<span style="color:#3b78ff">~</span>$ cat ~/.ssh/id_demo`,
        D(begin),
        ...[1, 2, 3, 4].map((i) => S("api-key", fake(i))),
        S("api-key", Buffer.from("end").toString("base64")),
        D(end),
        `<span style="color:#16c60c">user@demo</span>:<span style="color:#3b78ff">~</span>$`,
      ].join("\n") + `</pre></body>`;
    })(),
  },
  {
    file: "env-passwords.png",
    about: "A .env file and a YAML snippet: the values after password and secret labels are covered, the labels and unrelated settings are not",
    html: `<body style="margin:0;background:#fafafa">
      <pre style="font:14px/1.6 ${MONO_FONT};color:#24292f;padding:16px 20px;margin:0;width:720px">` + [
        `# .env (made-up values)`,
        `DB_HOST=localhost`,
        `DB_PASSWORD=${S("api-key", "fake-password-123")}`,
        `SECRET_KEY=${S("api-key", "not-a-real-secret-42")}`,
        `PASSWORD_MIN_LENGTH=${D("8")}`,
        ``,
        `# config.yml`,
        `database:`,
        `  user: demo`,
        `  password: ${S("api-key", "hunter2-fake")}`,
        `  client_secret: ${S("api-key", "fake-client-secret")}`,
        // Not a decoy: tesseract reads the mask as letters ("2eeeHEKK"), and covering a mask does no harm.
        `  admin_password: ********`,
      ].join("\n") + `</pre></body>`,
  },
  { file: "env-light.png", about: "A .env file in a light editor", html: envFile(ENV()) },
  { file: "env-dark.png", about: "A .env file in a dark editor", html: envFile(ENV(), DARK) },
  { file: "env-small.png", about: "A .env file in 12px text", html: envFile(ENV(), { size: 12 }) },
  { file: "env-dark-125.png", about: "A .env file in a dark editor on a display scaled to 125%", html: envFile(ENV(), DARK), scale: 1.25 },
  { file: "env-light-150.png", about: "A .env file in a light editor on a display scaled to 150%", html: envFile(ENV()), scale: 1.5 },
  {
    file: "env-long.png",
    about: "A long .env file in small text, where many lines need a second reading",
    html: envFile(["DEV", "STAGE", "PROD"].flatMap((p) => ENV().map(([k, v]) => [`${p}_${k}`, v])), { ...DARK, size: 12 }),
  },
  {
    file: "wrapped.png",
    about: "A narrow column where an IBAN and a key wrap onto the next line",
    html: `<body style="margin:0;background:#fff">
      <div style="font:15px/1.5 ${UI_FONT};color:#1f2328;padding:16px 20px;width:250px;word-break:break-all">
        <p style="margin:0 0 12px">Pay to IBAN ${S("iban", "DE89 3704 0044 0532 0130 00")} by Friday.</p>
        <p style="margin:0">Token: ${S("api-key", "a8F3kQ9zTm2Xv7TqB7nP4wRt5YcE6uHs")}</p>
      </div></body>`,
  },
  ...[["wrap-terminal.png", 1], ["wrap-terminal-150.png", 1.5]].map(([file, scale]) => ({
    file,
    scale,
    about: `A narrow terminal at ${scale * 100}% where passwords and keys go on over the next lines, with nothing in front of them`,
    // 44 characters wide. No line that wraps is followed by more output that could pass as its rest.
    html: terminal(44, [
      "user@demo:~$ cat settings",
      `DB_HOST=${D("localhost")}`,
      `DB_PASSWORD=${S("api-key", "correct-horse-battery-staple-but-made-up")}`,
      `LOG_LEVEL=${D("debug")}`,
      `SESSION_SECRET=${S("api-key", "this-is-a-very-long-made-up-secret-that-needs-three-lines-in-a-narrow-window")}`,
      D("APP_NAME=demo-shop"),
      // Windows reads this line at 150% from the "k" on; everything after the "s" is still checked there.
      `API_KEY=${S("api-key", "s", scale > 1 && { windows: "reads the line without its first 9 characters" })}${S("api-key", "k-live-9fJ2kXm8QpRt5vXz7aBcQ3WdfakeKeyvalue")}`,
      `# ${D("end of file")}`,
      "user@demo:~$",
    ]),
  })),
  ...[["wrap-words.png", 1], ["wrap-words-125.png", 1.25]].map(([file, scale]) => ({
    file,
    scale,
    about: `A narrow terminal at ${scale * 100}% where what is left of each password looks like something else: a word on a button, a name with an @, a number`,
    html: terminal(44, [
      "user@demo:~$ cat settings",
      `DB_PASSWORD=${S("api-key", "correct-horse-battery-made-up-xyStaple")}`,
      `LOG_LEVEL=${D("debug")}`,
      `SMTP_PASSWORD=${S("api-key", "fake-value-for-a-test-only-xyzp@ssw0rd")}`,
      `APP_PORT=${D("8080")}`,
      `REDIS_PASSWORD=${S("api-key", "another-made-up-value-for-it-2026")}`,
      D("Connected to the server"),
      "user@demo:~$",
    ]),
  })),
  ...[["turkish.png", 1], ["turkish-150.png", 1.5]].map(([file, scale]) => ({
    file,
    scale,
    about: `Turkish labels for passwords at ${scale * 100}%, read by an engine set to English, beside settings that are not secrets`,
    html: rows([
      ["Kullanıcı:", "demo"],
      ["Şifre:", S("api-key", "Ankara2024demo")],
      ["Parola:", S("api-key", "uydurma-parola-1")],
      ["Yeni şifreniz:", S("api-key", "ornek-deger-42")],
      ["Wi-Fi şifresi:", S("api-key", "misafir-agi-demo")],
      ["ŞİFRE:", S("api-key", "BUYUK-harf-7")],
      ["Şifreleme:", D("AES-256")],
      ["Parola uzunluğu:", D("8")],
      ["Şehir:", D("Ankara")],
    ], { size: 15 }),
  })),
  {
    file: "turkish-env.png",
    about: "A .env file with Turkish names for passwords",
    html: envFile([
      ["VERITABANI", D("demo")],
      ["DB_SIFRE", S("api-key", "ornek-sifre-123")],
      ["SMTP_PAROLA", S("api-key", "uydurma-bir-deger")],
      ["SIFRELEME", D("aes")],
      ["PORT", D("8080")],
    ], DARK),
  },
  {
    file: "wrap-curl.png",
    about: "A curl command in a dark terminal with a quoted password that goes on over the next line, and output after it",
    html: terminal(44, [
      `$ curl -d "password=${S("api-key", "open-sesame-fake-password-77")}" ${D("https://example.com")}`,
      D("Connected to the server"),
      D("Done"),
    ]),
  },
  ...[["", "", 1], ["-125", " on a display scaled to 125%", 1.25]].map(([name, where, scale]) => ({
    file: `headers${name}.png`,
    about: `HTTP headers with credentials in a terminal${where}`,
    scale,
    html: terminal(64, [
      `$ curl -H "Authorization: Bearer ${S("api-key", "abc123-demo-value")}" ${D("https://example.com")}`,
      `Authorization: Bearer ${S("api-key", "made-up-token-42")}`,
      `Authorization: Basic ${S("api-key", "bWFkZXVwOm5vdHJlYWw")}`,
      `Accept: ${D("application/json")}`,
      `Cookie: ${S("api-key", "session=abc123demo")}`,
      `Content-Length: ${D("348")}`,
      D("Basic plan"),
      D("Done"),
    ]),
  })),
  ...scenes({ S, D }),
];

const browser = await chromium.launch({ executablePath, headless: true });
// With a name prefix, the other cases keep the image and boxes they have.
const only = process.argv[2] ?? "";
const kept = only ? JSON.parse(readFileSync(join(out, "cases.json"), "utf8")) : [];
const manifest = [];
for (const c of cases) {
  if (!c.file.startsWith(only)) {
    const old = kept.find((k) => k.file === c.file);
    if (old) manifest.push(old);
    continue;
  }
  const scale = c.scale ?? 1;
  const page = await browser.newPage({ deviceScaleFactor: scale, viewport: { width: 1000, height: 1200 } });
  await page.setContent(c.html);
  const { box, secrets, decoys } = await page.evaluate(() => {
    const r = document.body.firstElementChild.getBoundingClientRect();
    const rects = (el) => [...el.getClientRects()].map((q) => [q.x, q.y, q.width, q.height]);
    const secrets = [...document.querySelectorAll("[data-secret]")].map((el) => ({
      category: el.dataset.secret,
      text: el.textContent,
      ...(el.dataset.knownMisses && { known_misses: JSON.parse(el.dataset.knownMisses) }),
      // One box per line the secret is drawn on.
      rects: rects(el),
    }));
    const decoys = [...document.querySelectorAll("[data-decoy]")].map((el) => ({ text: el.textContent, rects: rects(el) }));
    return { box: { x: 0, y: 0, width: Math.ceil(r.right), height: Math.ceil(r.bottom) }, secrets, decoys };
  });
  const clip = { ...box, ...c.clip };
  await page.screenshot({ path: join(out, c.file), clip });
  await page.close();
  // Boxes in image pixels, cut to the captured area.
  const px = (v) => Math.round(v * scale);
  for (const s of [...secrets, ...decoys]) {
    s.rects = s.rects
      .map(([x, y, w, h]) => [Math.max(x, clip.x), Math.max(y, clip.y), Math.min(x + w, clip.x + clip.width), Math.min(y + h, clip.y + clip.height)])
      .filter(([x0, y0, x1, y1]) => x1 - x0 > 1 && y1 - y0 > 1)
      .map(([x0, y0, x1, y1]) => [px(x0 - clip.x), px(y0 - clip.y), px(x1 - x0), px(y1 - y0)]);
  }
  manifest.push({ file: c.file, about: c.about, secrets, ...(decoys.length && { decoys }) });
  console.log("wrote", c.file);
}
await browser.close();

writeFileSync(join(out, "cases.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("wrote cases.json");
