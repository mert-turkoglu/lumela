<p align="center">
  <img src="branding/lumela-icon.svg" width="112" height="112" alt="Lumela logo">
</p>

<h1 align="center">Lumela</h1>

<p align="center">
  <b>A screenshot tool that finds passwords, tokens, emails and IPs, and covers them before you share.</b><br>
  It also adds a background, arrows and text, and copies text out of a screenshot.<br>
  Windows, macOS and Linux. Free and open source, and nothing is uploaded.
</p>

<p align="center">
  English · <a href="README.tr.md">Türkçe</a> · <a href="README.de.md">Deutsch</a> · <a href="README.es.md">Español</a> · <a href="README.ru.md">Русский</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="https://github.com/mert-turkoglu/lumela/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/mert-turkoglu/lumela?display_name=tag&sort=semver&color=db2777"></a>
  <a href="https://github.com/mert-turkoglu/lumela/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/mert-turkoglu/lumela/total?color=db2777"></a>
  <a href="https://github.com/mert-turkoglu/lumela/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/mert-turkoglu/lumela/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555">
  <a href="https://tauri.app"><img alt="Built with Tauri" src="https://img.shields.io/badge/built%20with-Tauri%202-24c8db"></a>
</p>

<p align="center">
  <a href="#download">Download</a> ·
  <a href="#what-auto-redact-finds">Auto redact</a> ·
  <a href="#features">Features</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#build-from-source">Build</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <img src="docs/demo.gif" alt="A terminal screenshot in Lumela: one click on Auto redact finds an IP address, two passwords, an API key, an email and a bearer token, covers them with solid boxes, then a background is added and the result is copied" width="900">
</p>

## Why Lumela?

I send a lot of screenshots to vendors and other teams at work, and there is always something in them: an internal IP, a token in a log, a customer's email. Lumela finds those for you, so you don't have to cover them one by one.

- **Nothing is uploaded.** Capture, text recognition and redaction run on your device.
- **You check before it covers.** It shows what it found. Skip an area or add one, then cover them all.
- **Ready to share.** A matching background, padding, rounded corners and a shadow, plus arrows and text.
- **Everything is free.** No accounts, no subscriptions, no watermark.
- **Fast.** Native capture and a small installer (about 4 MB on Windows, 12 MB on macOS).
- **Same app everywhere.** Windows, macOS and Linux get the same editor, shortcuts and features.

If Lumela saves you some manual redacting, a ⭐ on GitHub helps other people find it.

## What auto redact finds

| | Examples |
|---|---|
| **Passwords** | `DB_PASSWORD=...`, `password: ...`, `şifre: ...`, `postgres://user:password@host`, `curl -u user:password` |
| **Keys and tokens** | `sk-...`, `ghp_...`, JWTs, private keys, `Authorization: Bearer ...`, `Cookie: ...`, `--token ...` |
| **Personal data** | Emails, credit card numbers, IBANs, Turkish ID numbers, and phone numbers if you turn that on |
| **Network** | IPv4 and IPv6 addresses |
| **Your own words** | A list of names to always cover, such as a company, host or project |

It reads `.env` files, terminals, tables and forms, also when a secret wraps onto the next line.

It can still miss something. A password with nothing next to it that says it is one looks like any other word, and sometimes the text recognition skips a line. So look at the picture before you send it. If it misses something, [open an issue](https://github.com/mert-turkoglu/lumela/issues/new/choose), but please don't attach a real secret.

## Download

Get the installer for your system from the [latest release](https://github.com/mert-turkoglu/lumela/releases/latest):

| System | File |
|---|---|
| Windows 10 / 11 (x64) | `Lumela_<version>_x64-setup.exe` or `.msi` |
| macOS 10.15+ (Apple silicon and Intel) | `Lumela_<version>_universal.dmg` |
| Linux (x64): Ubuntu 22.04+, Debian 12+, Fedora 36+ or similar | `Lumela_<version>_amd64.AppImage` or `.deb` |

Or install it with a package manager:

```bash
brew trust mert-turkoglu/tap && brew install --cask mert-turkoglu/tap/lumela                             # macOS (Homebrew)
scoop install https://raw.githubusercontent.com/mert-turkoglu/lumela/main/packaging/scoop/lumela.json   # Windows (Scoop)
```

winget (`MertTurkoglu.Lumela`) is under review in [microsoft/winget-pkgs#476618](https://github.com/microsoft/winget-pkgs/pull/476618).

Lumela checks for new versions in the background and offers a one-click update: it downloads, checks the signature, installs and restarts, so there is nothing to uninstall or download again. On Linux this works with the AppImage; with the `.deb` the update button opens the release page.

> [!NOTE]
> Installers are not code-signed yet, so the operating system warns on first launch.
>
> **Windows:** *More info* → *Run anyway*.
>
> **macOS 15 and later:** open Lumela once and close the warning, then go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to the Lumela message. On macOS 14 and earlier, right-click the app → *Open* is enough. Installing with Homebrew skips this step.
>
> **Linux:** the `.deb` installs `tesseract-ocr` for text recognition. With the AppImage, install it yourself (`sudo apt install tesseract-ocr`, `sudo dnf install tesseract` or `sudo pacman -S tesseract tesseract-data-eng`).

## Features

| | |
|---|---|
| **Capture** | Area, window (press <kbd>Space</kbd> while capturing) or full screen, with global shortcuts and a tray menu. Multi-monitor. Open from a file, the clipboard or drag and drop. |
| **Beautify** | Automatic background from the screenshot's edge colour, auto-balance, gradients, solid colours, your own image or desktop wallpaper, padding, inset, corner radius and shadow. Or no background at all, to share the screenshot as captured. |
| **Sizes** | Free, 1:1, 4:3, 3:2, 16:9, 9:16 and presets for X/Twitter, Instagram, LinkedIn, Facebook and YouTube. |
| **Annotate** | Arrows (straight, curved, double, line), text, rectangles, ellipses, highlights, numbered steps and a freehand pen or highlighter. Crop, zoom in, move, resize, layer order and undo/redo. |
| **Redact** | Solid boxes by default, or pixelate and blur, which can sometimes be read back. **Auto redact** finds [passwords, keys, emails and more](#what-auto-redact-finds) in one click. |
| **Pin** | Keep a result on top of other windows as a reference: move it, resize it with the scroll wheel, fade it, open several. On Linux, staying on top is up to the window manager: it works on X11 and may not on some Wayland compositors. |
| **Copy text** | On-device text recognition: select words on the image and copy them. |
| **Export** | Copy, save, save as PNG/JPEG/WebP, or drag straight into another app. Lossless PNG compression, adjustable JPEG/WebP quality. Optional watermark. |
| **Organise** | Presets, a history of past screenshots with their edits, and configurable shortcuts. |
| **Languages** | English, Turkish and German. [Add yours!](CONTRIBUTING.md#translations) |

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/result.png" alt="Exported terminal screenshot with six covered secrets, a gradient background, an arrow and a note"></td>
    <td width="50%"><img src="docs/screenshots/text-select.png" alt="Selecting recognised text on a screenshot"></td>
  </tr>
  <tr>
    <td align="center"><sub>Exported image</sub></td>
    <td align="center"><sub>Select and copy text from any screenshot</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/editor-light.png" alt="Lumela editor in the light theme showing the six areas auto redact found, before covering them"></td>
    <td width="50%"><img src="docs/screenshots/settings.png" alt="Lumela settings window"></td>
  </tr>
  <tr>
    <td align="center"><sub>Check what was found before covering it</sub></td>
    <td align="center"><sub>Settings</sub></td>
  </tr>
</table>

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>2</kbd> | Capture an area (<kbd>Space</kbd> switches to window mode) |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>3</kbd> | Capture a window |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>1</kbd> | Capture the full screen |
| <kbd>Ctrl</kbd>+<kbd>C</kbd> / <kbd>Ctrl</kbd>+<kbd>S</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> | Copy / Save / Save as |
| <kbd>Ctrl</kbd>+<kbd>V</kbd> / <kbd>Ctrl</kbd>+<kbd>O</kbd> | Open from the clipboard / a file |
| <kbd>Ctrl</kbd>+<kbd>P</kbd> | Pin the result on top of other windows (in the pin: scroll to resize, <kbd>-</kbd> / <kbd>+</kbd> for opacity, <kbd>Esc</kbd> to close) |
| <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd> <kbd>5</kbd> <kbd>T</kbd> <kbd>V</kbd> | Arrow, text, redact, shape, step, select text, select |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Ctrl</kbd>+<kbd>Y</kbd> | Undo / redo |
| <kbd>Delete</kbd>, <kbd>[</kbd> <kbd>]</kbd> | Delete, send backward / bring forward |

Capture shortcuts can be changed in **Settings → Shortcuts**. On macOS use <kbd>Cmd</kbd> where it says <kbd>Ctrl</kbd>.

## Build from source

Requirements: [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs) (stable) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system.

```bash
git clone https://github.com/mert-turkoglu/lumela.git
cd lumela
npm install
npm run tauri dev      # run the app in development mode
npm run tauri build    # build installers into src-tauri/target/release/bundle
```

Tests:

```bash
npm test                         # front-end unit tests (Vitest)
cd src-tauri && cargo test       # Rust tests, including real OCR on your platform
npm run dev & npm run e2e        # headless browser smoke test (needs Chrome)
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the app is put together.

## Contributing

Bug reports, ideas, translations and pull requests are all welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and please follow our [Code of Conduct](CODE_OF_CONDUCT.md).
Found a security issue? See [SECURITY.md](SECURITY.md).

## Privacy

Lumela has no accounts and no telemetry. Screenshots, history and settings stay on your computer. The only network request is the update check against this repository's releases.

## License

Lumela is free software: you can redistribute it and/or modify it under the terms of the [GNU General Public License v3.0](LICENSE) or (at your option) any later version.
