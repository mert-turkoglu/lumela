import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "./beautify";
import { mergeSaved, useStore } from "./store";

describe("presets", () => {
  beforeEach(() => useStore.setState({ beautify: DEFAULT_SETTINGS, presets: [], activePresetId: null, lastPresetId: null }));

  it("saves, applies and remembers the last preset", () => {
    const s = useStore.getState();
    s.setBeautify({ padding: 40 });
    const id = useStore.getState().savePreset("Blog");
    useStore.getState().setBeautify({ padding: 5 });
    expect(useStore.getState().activePresetId).toBeNull();
    useStore.getState().applyPreset(id);
    expect(useStore.getState().beautify.padding).toBe(40);
    expect(useStore.getState().activePresetId).toBe(id);
    expect(useStore.getState().lastPresetId).toBe(id);
  });

  it("overwrites a preset with the same name and deletes", () => {
    useStore.getState().savePreset("A");
    useStore.getState().setBeautify({ radius: 30 });
    const id = useStore.getState().savePreset("A");
    expect(useStore.getState().presets).toHaveLength(1);
    expect(useStore.getState().presets[0].beautify.radius).toBe(30);
    useStore.getState().deletePreset(id);
    expect(useStore.getState().presets).toHaveLength(0);
    expect(useStore.getState().lastPresetId).toBeNull();
  });

  it("saves 'No background' in a preset", () => {
    useStore.getState().setBeautify({ frame: false });
    const id = useStore.getState().savePreset("Plain");
    useStore.getState().setBeautify({ frame: true });
    useStore.getState().applyPreset(id);
    expect(useStore.getState().beautify.frame).toBe(false);
  });

  it("keeps the frame on for presets saved before 'No background' existed", () => {
    const { frame: _, ...old } = DEFAULT_SETTINGS;
    useStore.setState({ presets: [{ id: "old", name: "Old", beautify: old as typeof DEFAULT_SETTINGS }] });
    useStore.getState().applyPreset("old");
    expect(useStore.getState().beautify.frame).toBe(true);
  });
});

describe("settings saved by older versions", () => {
  const merge = (persisted: unknown) => mergeSaved(persisted, useStore.getState());

  it("cover auto redactions with solid boxes and look for IBANs", () => {
    // Saved before the cover style and the IBAN category existed, with the user's own choices.
    const old = { prefs: { autoRedact: { emails: false, creditCards: true, ipAddresses: true, apiKeys: true, customWords: ["acme"] } } };
    const { prefs } = merge(old);
    expect(prefs.autoRedactMode).toBe("solid");
    expect(prefs.autoRedact.ibans).toBe(true);
    expect(prefs.autoRedact.emails).toBe(false);
    expect(prefs.autoRedact.customWords).toEqual(["acme"]);
  });

  it("look for national ID numbers, unless the user turned that off", () => {
    const old = { prefs: { autoRedact: { emails: true, creditCards: true, ibans: true, ipAddresses: true, apiKeys: true, customWords: [] } } };
    expect(merge(old).prefs.autoRedact.nationalIds).toBe(true);
    expect(merge({ prefs: { autoRedact: { nationalIds: false } } }).prefs.autoRedact.nationalIds).toBe(false);
  });

  it("leave phone numbers off, and keep them on for users who turned them on", () => {
    const old = { prefs: { autoRedact: { emails: true, creditCards: true, ibans: true, ipAddresses: true, apiKeys: true, customWords: [] } } };
    expect(merge(old).prefs.autoRedact.phones).toBe(false);
    expect(merge({ prefs: { autoRedact: { phones: true } } }).prefs.autoRedact.phones).toBe(true);
  });

  it("keep a cover style the user chose", () => {
    expect(merge({ prefs: { autoRedactMode: "blur" } }).prefs.autoRedactMode).toBe("blur");
  });

  it("export JPEG at quality 92, as before quality could be chosen", () => {
    const { prefs } = merge({ prefs: { format: "jpeg", saveDir: "D:\\shots" } });
    expect(prefs.quality).toBe(92);
    expect(prefs.format).toBe("jpeg");
    expect(prefs.saveDir).toBe("D:\\shots");
  });

  it("keep a chosen format and quality, within the slider's range", () => {
    expect(merge({ prefs: { format: "webp", quality: 70 } }).prefs).toMatchObject({ format: "webp", quality: 70 });
    expect(merge({ prefs: { quality: 5 } }).prefs.quality).toBe(50);
    expect(merge({ prefs: { quality: "high" } }).prefs.quality).toBe(92);
  });

  it("fall back to PNG for a format this version does not know", () => {
    expect(merge({ prefs: { format: "avif" } }).prefs.format).toBe("png");
  });
});
