// Screens as people really capture them: windows with a title bar, sidebars, line numbers, coloured prompts,
// tables and forms. Used by redact-fixtures.mjs; every secret here is made up.
const UI = `'Segoe UI', 'Helvetica Neue', Arial, sans-serif`;
const MONO = `Consolas, 'Cascadia Mono', Menlo, 'DejaVu Sans Mono', monospace`;

const span = (color, text) => `<span style="color:${color}">${text}</span>`;

/** A window with a title bar on a coloured desktop. */
const win = (title, body, { width = 860, bg = "#1e1e2e", bar = "#313244", fg = "#cdd6f4" } = {}) => `
  <body style="margin:0"><div style="display:inline-block;padding:28px;background:linear-gradient(135deg,#5b6ee1,#b55fb0)">
    <div style="width:${width}px;border-radius:10px;overflow:hidden;background:${bg};color:${fg};box-shadow:0 10px 30px #0006">
      <div style="display:flex;align-items:center;gap:7px;height:32px;padding:0 12px;background:${bar};font:12px ${UI}">
        ${["#ff5f57", "#febc2e", "#28c840"].map((c) => `<i style="width:11px;height:11px;border-radius:50%;background:${c}"></i>`).join("")}
        <span style="flex:1;text-align:center">${title}</span>
      </div>${body}
    </div></div></body>`;

const pre = (lines, { size = 14, pad = "12px 16px" } = {}) =>
  `<pre style="font:${size}px/1.5 ${MONO};margin:0;padding:${pad};white-space:pre-wrap;word-break:break-all">${lines.join("\n")}</pre>`;

/** A name/value table with lines between the rows. */
const table = (items, { size = 13, line = "#d0d7de", name = "#1f2328", col = 230 } = {}) =>
  `<div style="font:${size}px/1.4 ${UI}">` + items.map(([k, v]) =>
    `<div style="display:flex;border-bottom:1px solid ${line};padding:7px 14px"><div style="width:${col}px;color:${name}">${k}</div><div style="flex:1;font-family:${MONO}">${v}</div></div>`).join("") + `</div>`;

export const scenes = ({ S, D }) => {
  const key = (text, misses) => S("api-key", text, misses);
  const prompt = `${span("#a6e3a1", "demo@laptop")} ${span("#89b4fa", "~/shop")} $`;
  const LIGHT = { bg: "#ffffff", bar: "#e9ebee", fg: "#1f2328" };
  const network = ({ dark }) => {
    const noNames = dark ? undefined : { tesseract: "some versions do not read the column with the names" };
    const c = dark ? { bg: "#202124", side: "#292a2d", fg: "#e8eaed", dim: "#9aa0a6", line: "#3c4043" } : { bg: "#fff", side: "#f1f3f4", fg: "#202124", dim: "#5f6368", line: "#dadce0" };
    const row = ([k, v]) => `<div style="display:flex;padding:3px 0"><div style="width:190px;color:${c.dim}">${k}</div><div style="flex:1">${v}</div></div>`;
    return win("DevTools - localhost:3000", `<div style="display:flex;font:12px/1.5 ${UI}">
      <div style="width:170px;background:${c.side};border-right:1px solid ${c.line};padding:8px 12px">
        ${["Name", "session", "cart?id=42", "app.js", "logo.svg"].map((t) => `<div style="padding:3px 0">${t}</div>`).join("")}</div>
      <div style="flex:1;padding:8px 14px">
        <div style="font-weight:600">Request Headers</div>
        ${[
          ["Accept", D("application/json")],
          ["Authorization", `Bearer ${key("made-up-token-42")}`],
          ["Cache-Control", D("no-cache")],
          ["Cookie", key("sid=abc123demo; theme=dark", noNames)],
          ["Host", D("localhost:3000")],
          ["X-Api-Key", key("demo-value-for-tests", noNames)],
        ].map(row).join("")}
      </div></div>`, { bg: c.bg, bar: c.side, fg: c.fg });
  };

  return [
    {
      file: "scene-terminal.png",
      about: "A terminal window with a coloured prompt and secrets inside commands",
      html: win("demo@laptop: ~/shop", pre([
        `${prompt} git status`,
        D("On branch main, nothing to commit"),
        `${prompt} export API_TOKEN=${key("demo-token-only-42")}`,
        `${prompt} docker run -e POSTGRES_PASSWORD=${key("winter-demo-pass")} -p ${D("5432:5432")} ${D("postgres:16")}`,
        `${prompt} curl -s -H "Authorization: Bearer ${key("abc123-demo")}" ${D("http://localhost:3000/orders")}`,
        D(`{"orders": 12, "status": "ok"}`),
        `${prompt} psql postgres://shop:${key("notreal-pass", { windows: "stops reading the line after \"shop:\"" })}@db.local:5432/shop`,
        `${prompt} deploy --token ${key("made-up-deploy-7")} --region ${D("eu-west-1")}`,
        D("Deployed in 14 seconds"),
      ])),
    },
    {
      file: "scene-browser.png",
      about: "A browser window with a token in the address bar and a table of keys",
      html: win("Demo shop", `
        <div style="background:#f1f3f4;padding:8px 14px"><div style="background:#fff;border-radius:16px;padding:5px 16px;font:14px ${UI}">
          ${D("example.com/reset")}?token=${key("made-up-reset-42")}</div></div>
        <div style="padding:14px 20px;font:14px/1.6 ${UI}"><b style="font-size:18px">${D("Choose a new password")}</b>
          <div>${D("Use at least 12 characters. Forgot it again? Contact support.")}</div>
          <div style="margin-top:12px;font-weight:600">Recovery token</div><div>${key("demo-recovery-7731")}</div>
          <div style="margin-top:12px">${D("Password last changed on 2026-11-30")}</div></div>`, { ...LIGHT, width: 640 }),
    },
    {
      file: "scene-powershell.png",
      about: "A PowerShell window with secrets in variables and options",
      html: win("Windows PowerShell", pre([
        `PS C:\\demo> $env:DB_PASSWORD = "${key("fake-password-123")}"`,
        `PS C:\\demo> .\\deploy.ps1 -Region ${D("westeurope")}`,
        `PS C:\\demo> curl.exe -u admin:${key("made-up-pass-5")} ${D("http://localhost:3000")}`,
        `PS C:\\demo> git push https://demo:${key("notreal-token-9")}@example.com/shop.git`,
        D("Everything up-to-date"),
      ]), { bg: "#012456", bar: "#e9ebee", fg: "#eeedf0", width: 760 }).replace("text-align:center", "text-align:center;color:#1f2328"),
    },
    // Tesseract splits emails and addresses at the dots of this font family, more so on dense displays.
    ...[1, 1.5, 2].flatMap((scale) => [["dark", { bg: "#1e1e2e", fg: "#cdd6f4", bar: "#313244" }], ["light", LIGHT]].map(([theme, colors]) => ({
      file: `scene-contacts-${theme}-${scale * 100}.png`,
      about: `Emails and IP addresses in a ${theme} terminal at ${scale * 100}%`,
      scale,
      html: win("contacts", `<pre style="font:20px/1.8 Menlo,'DejaVu Sans Mono',Consolas,monospace;margin:0;padding:18px 24px">` + [
        `ALERT_EMAIL=${S("email", "j", { windows: "drops the first letter" })}${S("email", "ane.doe@example.com")}`,
        `DB_HOST=${S("ip-address", "10.24.8.130", theme === "dark" && scale === 1 && { windows: "does not read the line" })}`,
        `From: ${S("email", "j.smith@mail.example.org")} ${D("Mon 10:42")}`,
        `ping ${S("ip-address", "192.168.10.24")} ${D("64 bytes")}`,
        `${D("Version 2.14.3. See example.com")}`,
        `${D("Send it to jane. Thanks")}`,
      ].join("\n") + `</pre>`, { ...colors, width: 640 }),
    }))),
    {
      file: "scene-logs.png",
      about: "Container logs with a coloured service name before each line",
      html: win("docker compose logs", pre([
        `${span("#89dceb", "db-1  |")} ${D("ready to accept connections")}`,
        `${span("#f9e2af", "api-1 |")} DB_PASSWORD=${key("fake-password-123", { windows: "does not read the line" })}`,
        `${span("#f9e2af", "api-1 |")} connecting to redis://:${key("cache-demo-pass")}@cache:6379`,
        `${span("#f9e2af", "api-1 |")} ${span("#a6e3a1", "INFO")} ${D("listening on port 3000")}`,
        `${span("#f9e2af", "api-1 |")} ${span("#f38ba8", "WARN")} login failed, password: ${key("Spring2026demo")}`,
        `${span("#f9e2af", "api-1 |")} ${D("GET /health 200 3ms")}`,
      ], { size: 13 })),
    },
    {
      file: "scene-editor.png",
      about: "A code editor with a file tree, tabs and line numbers",
      html: win("config.ts - shop", `<div style="display:flex">
        <div style="width:170px;background:#181825;font:13px/1.8 ${UI};padding:8px 14px">${["EXPLORER", "src", "config.ts", "server.ts", ".env", "package.json"].join("<br>")}</div>
        <div style="flex:1">${pre([
          `import { connect } from "./db";`,
          ``,
          `export const config = {`,
          `  apiKey: ${span("#a6e3a1", `"${key("demo-key-in-code")}"`)},`,
          `  dbPassword: ${span("#a6e3a1", `"${key("Hunter2-example")}"`)},`,
          `  region: ${span("#a6e3a1", `"${D("eu-west-1")}"`)},`,
          `  retries: ${D("3")},`,
          `};`,
          `const client_secret = ${span("#a6e3a1", `'${key("just-made-this-up", { windows: "does not read the value" })}'`)};`,
          `const passwordField = ${D("document.querySelector")}("input");`,
        ].map((l, i) => `${span("#6c7086", String(i + 1).padStart(2))}  ${l}`))}</div></div>`, { width: 900 }),
    },
    {
      file: "scene-diff.png",
      about: "A diff with red and green lines",
      html: win("Changes in app.yml", `<div style="font:13px/1.6 ${MONO};white-space:pre">` + [
        ["", ` name: ${D("shop")}`],
        ["#ffebe9", `-password: ${key("old-demo-pass")}`],
        ["#dafbe1", `+password: ${key("new-demo-pass")}`],
        ["", ` replicas: ${D("2")}`],
        ["#dafbe1", `+api_token: ${key("sample-token-9")}`],
        ["", ` image: ${D("shop:1.4.2")}`],
      ].map(([bg, l]) => `<div style="background:${bg};padding:0 14px">${l}</div>`).join("") + `</div>`, { ...LIGHT, width: 620 }),
    },
    { file: "scene-network-light.png", about: "Request headers in a browser's developer tools", html: network({ dark: false }) },
    { file: "scene-network-dark.png", about: "Request headers in dark developer tools at 150%", scale: 1.5, html: network({ dark: true }) },
    {
      file: "scene-variables.png",
      about: "Environment variables in a hosting dashboard, name and value in columns",
      html: win("Project settings", table([
        ["NODE_ENV", D("production")],
        ["DATABASE_PASSWORD", key("fake-password-123")],
        ["STRIPE_SECRET_KEY", key("not-a-real-secret", { windows: "does not read the name" })],
        ["LOG_LEVEL", D("debug")],
        ["SESSION_SECRET", key("keyboard-cat-demo")],
        ["PASSWORD_MIN_LENGTH", D("12")],
        ["REGION", D("eu-west-1")],
      ]), LIGHT),
    },
    {
      file: "scene-form.png",
      about: "A settings form with each label above its field",
      html: win("Connect your store", `<div style="font:14px/1.5 ${UI};padding:14px 24px">` + [
        ["Store name", D("Demo shop")],
        ["API key", key("demo-key-in-form")],
        ["Client secret", key("made-up-secret-7")],
        ["Region", D("Europe (Frankfurt)")],
        ["Password", key("Autumn2026demo")],
      ].map(([k, v]) => `<div style="font-weight:600;margin-top:10px">${k}</div><div style="border:1px solid #d0d7de;border-radius:6px;padding:6px 10px">${v}</div>`).join("")
        + `<div style="display:inline-block;margin:16px 0 6px;background:#1f883d;color:#fff;border-radius:6px;padding:6px 14px">${D("Save changes")}</div></div>`, { ...LIGHT, width: 520 }),
    },
    {
      file: "scene-chat.png",
      about: "A chat where somebody shares a login",
      html: win("#shop-dev", `<div style="font:15px/1.5 ${UI};padding:10px 20px">` + [
        ["Ada", D("Can somebody open the staging site?")],
        ["Lin", `Sure, password: ${key("staging-demo-42")}`],
        ["Lin", `and the token is ${key("tok-demo-8841")}`],
        ["Ada", D("Thanks, the password is wrong though")],
        ["Lin", D("Did you reset the password yesterday?")],
      ].map(([who, t]) => `<div style="margin:8px 0"><b>${who}</b> ${span("#59636e", "10:42")}<br>${t}</div>`).join("") + `</div>`, { ...LIGHT, width: 560 }),
    },
  ];
};
