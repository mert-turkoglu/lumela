// Export formats: file extensions, MIME types and the Save As dialog, kept pure for tests.

export type ExportFormat = "png" | "jpeg" | "webp";
export const EXPORT_FORMATS: ExportFormat[] = ["png", "jpeg", "webp"];

/** Quality JPEG always used before it could be chosen; also the WebP default. */
export const DEFAULT_QUALITY = 92;
export const MIN_QUALITY = 50;
export const MAX_QUALITY = 100;

const EXT: Record<ExportFormat, string> = { png: "png", jpeg: "jpg", webp: "webp" };
const MIME: Record<ExportFormat, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };
const LABEL: Record<ExportFormat, string> = { png: "PNG", jpeg: "JPEG", webp: "WebP" };
const EXTENSIONS: Record<ExportFormat, string[]> = { png: ["png"], jpeg: ["jpg", "jpeg"], webp: ["webp"] };

export const extFor = (f: ExportFormat) => EXT[f];
export const mimeFor = (f: ExportFormat) => MIME[f];
export const labelFor = (f: ExportFormat) => LABEL[f];
/** Whether the quality setting applies (lossy formats). */
export const usesQuality = (f: ExportFormat) => f !== "png";

export function isExportFormat(v: unknown): v is ExportFormat {
  return typeof v === "string" && (EXPORT_FORMATS as string[]).includes(v);
}

/** Quality as a whole number within the slider's range; the default for anything unusable. */
export function clampQuality(q: unknown): number {
  const n = typeof q === "number" ? q : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_QUALITY;
  return Math.min(MAX_QUALITY, Math.max(MIN_QUALITY, Math.round(n)));
}

/** Quality for canvas.toBlob, which takes 0–1. */
export const blobQuality = (q: number) => clampQuality(q) / 100;

/** The format a file name asks for by its extension, or null when it has none we write. */
export function formatOfPath(path: string): ExportFormat | null {
  const m = /\.([a-z0-9]+)$/i.exec(path);
  if (!m) return null;
  const ext = m[1].toLowerCase();
  return EXPORT_FORMATS.find((f) => EXTENSIONS[f].includes(ext)) ?? null;
}

/**
 * Where Save As writes and in which format: the extension the user typed wins; a name
 * without a known one gets the preferred format's extension added.
 */
export function resolveSavePath(path: string, preferred: ExportFormat): { path: string; format: ExportFormat } {
  const format = formatOfPath(path);
  return format ? { path, format } : { path: `${path}.${EXT[preferred]}`, format: preferred };
}

/** Save As filters, the preferred format first so the dialog starts on it. */
export function saveFilters(preferred: ExportFormat): { name: string; extensions: string[] }[] {
  return [preferred, ...EXPORT_FORMATS.filter((f) => f !== preferred)].map((f) => ({ name: LABEL[f], extensions: EXTENSIONS[f] }));
}

/** Whether encoded bytes are really of `format` (a webview without WebP encoding hands back PNG). */
export function bytesAre(bytes: Uint8Array, format: ExportFormat): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (format === "png") return bytes.length > 8 && bytes[0] === 0x89 && ascii(1, 4) === "PNG";
  if (format === "jpeg") return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
}
