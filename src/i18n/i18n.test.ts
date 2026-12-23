import { describe, expect, it } from "vitest";
import { en } from "./en";
import { de } from "./de";
import { DICTS, detectLang, LANGUAGES } from "./index";
import { tr } from "./tr";

function keys(o: object, prefix = ""): string[] {
  return Object.entries(o).flatMap(([k, v]) =>
    typeof v === "object" && v !== null ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}
const at = (d: object, k: string) => k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown>)[p], d);

describe("i18n", () => {
  it("every language has exactly the English keys", () => {
    for (const [code, d] of Object.entries(DICTS)) expect(keys(d).sort(), code).toEqual(keys(en).sort());
  });

  it("every language is listed in the language picker", () => {
    expect(LANGUAGES.map(([c]) => c).sort()).toEqual(Object.keys(DICTS).sort());
  });

  it("no string is left empty", () => {
    for (const d of Object.values(DICTS)) {
      for (const k of keys(d)) {
        const v = at(d, k);
        if (typeof v === "string") expect(v.trim(), k).not.toBe("");
      }
    }
  });

  it("keeps the {date} / {time} placeholders and functions of English", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      for (const k of keys(en)) {
        const e = at(en, k), v = at(d, k);
        expect(typeof v, `${code}.${k}`).toBe(typeof e);
        if (typeof e === "string") {
          for (const ph of e.match(/\{\w+\}/g) ?? []) expect(v as string, `${code}.${k}`).toContain(ph);
        }
      }
    }
  });

  it("detects the system language and falls back to English", () => {
    expect(detectLang(["tr-TR", "en-US"])).toBe("tr");
    expect(detectLang(["de-DE", "en-GB"])).toBe("de");
    expect(detectLang(["de-AT"])).toBe("de");
    expect(detectLang(["fr-FR", "de-CH"])).toBe("de");
    expect(detectLang(["fr-FR"])).toBe("en");
    expect(detectLang([])).toBe("en");
  });

  it("interpolates", () => {
    expect(en.toast.redacted(3)).toBe("3 sensitive area(s) redacted");
    expect(tr.toast.saved("a.png")).toBe("Kaydedildi: a.png");
    expect(en.settings.historyLimitOption(50)).toBe("Last 50 screenshots");
    expect(tr.settings.historyLimitOption(50)).toBe("Son 50 ekran görüntüsü");
    expect(en.settings.historyCleared(3)).toBe("3 screenshot(s) deleted");
    expect(de.toast.saved("a.png")).toBe("Gespeichert: a.png");
    expect(de.review.summary(2, 5)).toBe("2 von 5 Bereich(en) werden abgedeckt");
    expect(de.settings.install("v1.2")).toBe("v1.2 installieren");
  });
});
