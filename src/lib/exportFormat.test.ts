import { describe, expect, it } from "vitest";
import {
  blobQuality, bytesAre, clampQuality, DEFAULT_QUALITY, extFor, formatOfPath, isExportFormat, mimeFor, resolveSavePath, saveFilters,
  usesQuality,
} from "./exportFormat";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));

describe("export formats", () => {
  it("maps each format to its extension and MIME type", () => {
    expect([extFor("png"), extFor("jpeg"), extFor("webp")]).toEqual(["png", "jpg", "webp"]);
    expect([mimeFor("png"), mimeFor("jpeg"), mimeFor("webp")]).toEqual(["image/png", "image/jpeg", "image/webp"]);
  });

  it("uses quality only for lossy formats", () => {
    expect(usesQuality("png")).toBe(false);
    expect(usesQuality("jpeg")).toBe(true);
    expect(usesQuality("webp")).toBe(true);
  });

  it("recognises saved formats", () => {
    expect(["png", "jpeg", "webp"].every(isExportFormat)).toBe(true);
    expect(isExportFormat("gif")).toBe(false);
    expect(isExportFormat(undefined)).toBe(false);
  });
});

describe("quality", () => {
  it("defaults to 92, what JPEG used before", () => {
    expect(DEFAULT_QUALITY).toBe(92);
    expect(clampQuality(undefined)).toBe(92);
    expect(clampQuality("80")).toBe(92);
    expect(clampQuality(Number.NaN)).toBe(92);
  });

  it("stays within 50–100 as a whole number", () => {
    expect(clampQuality(75)).toBe(75);
    expect(clampQuality(10)).toBe(50);
    expect(clampQuality(140)).toBe(100);
    expect(clampQuality(80.6)).toBe(81);
  });

  it("is passed to the canvas as 0–1", () => {
    expect(blobQuality(92)).toBeCloseTo(0.92);
    expect(blobQuality(100)).toBe(1);
    expect(blobQuality(0)).toBe(0.5);
  });
});

describe("Save As", () => {
  it("takes the format from the extension the user typed", () => {
    expect(formatOfPath("C:\\a\\shot.webp")).toBe("webp");
    expect(formatOfPath("/a/shot.JPG")).toBe("jpeg");
    expect(formatOfPath("/a/shot.jpeg")).toBe("jpeg");
    expect(formatOfPath("/a/shot.png")).toBe("png");
    expect(formatOfPath("/a/shot.bmp")).toBeNull();
    expect(formatOfPath("/a/shot")).toBeNull();
    expect(formatOfPath("/a.webp/shot")).toBeNull();
  });

  it("keeps a known extension even when it differs from the preferred format", () => {
    expect(resolveSavePath("/a/shot.png", "webp")).toEqual({ path: "/a/shot.png", format: "png" });
    expect(resolveSavePath("/a/shot.jpg", "png")).toEqual({ path: "/a/shot.jpg", format: "jpeg" });
  });

  it("adds the preferred extension to a name without one", () => {
    expect(resolveSavePath("/a/shot", "webp")).toEqual({ path: "/a/shot.webp", format: "webp" });
    expect(resolveSavePath("/a/shot.v2", "jpeg")).toEqual({ path: "/a/shot.v2.jpg", format: "jpeg" });
  });

  it("lists every format, the preferred one first", () => {
    expect(saveFilters("webp")).toEqual([
      { name: "WebP", extensions: ["webp"] }, { name: "PNG", extensions: ["png"] }, { name: "JPEG", extensions: ["jpg", "jpeg"] },
    ]);
    expect(saveFilters("png")[0].name).toBe("PNG");
  });
});

describe("bytesAre", () => {
  it("checks the file signature of each format", () => {
    expect(bytesAre(bytes([0x89], "PNG", [13, 10, 26, 10, 0]), "png")).toBe(true);
    expect(bytesAre(bytes([0xff, 0xd8, 0xff, 0xe0]), "jpeg")).toBe(true);
    expect(bytesAre(bytes("RIFF", [1, 2, 3, 4], "WEBPVP8 "), "webp")).toBe(true);
  });

  it("notices a webview that returned PNG when asked for WebP", () => {
    const png = bytes([0x89], "PNG", [13, 10, 26, 10, 0, 0, 0, 0]);
    expect(bytesAre(png, "webp")).toBe(false);
    expect(bytesAre(bytes("RIFF", [0, 0, 0, 0], "WAVE"), "webp")).toBe(false);
    expect(bytesAre(new Uint8Array(), "webp")).toBe(false);
  });
});
