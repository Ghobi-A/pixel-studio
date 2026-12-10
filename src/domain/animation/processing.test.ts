import { describe, expect, it } from "vitest";
import { cleanProcessing } from "@/app/projects/[projectId]/animation/processing-fields";
import { SpriteProcessing } from "@/contracts";
import { recommendProcessing } from "./processing";

describe("processing recommendation", () => {
  it("recommends native detail for repository imports, even at pixel-art sizes", () => {
    const r = recommendProcessing({ payload: { logicalSize: [32, 32] }, technicalReport: { repositoryImport: { source: "cast/kai.png" } } });
    expect(r.mode).toBe("native_detail");
    expect(r.reason.en).toContain("imported from a repository (32×32)");
  });

  it("recommends native detail above the 64 px presets, including rectangular sprites", () => {
    expect(recommendProcessing({ payload: { logicalSize: [256, 224] }, technicalReport: null })).toMatchObject({ mode: "native_detail", reason: { en: "High-resolution base (256×224): preserve native detail" } });
    expect(recommendProcessing({ payload: { logicalSize: [48, 65] }, technicalReport: {} }).mode).toBe("native_detail");
  });

  it("keeps automatic for conventional pixel-art bases", () => {
    expect(recommendProcessing({ payload: { logicalSize: [64, 64] }, technicalReport: null })).toMatchObject({ mode: "automatic", reason: { en: "64×64 base: conventional pixel art" } });
  });
});

describe("processing form cleanup", () => {
  it("drops options that do not apply to the mode and zero nudges, producing a valid contract value", () => {
    const loose = { mode: "native_detail", gridCellPx: 4, paletteColors: 16, alphaFloor: 8, scale: 0.5, frameOffsets: [{ frameId: "f01", offset: [0, 0] }, { frameId: "f02", offset: [3, -1] }] } as SpriteProcessing;
    const native = cleanProcessing(loose);
    expect(native).toEqual({ mode: "native_detail", scale: 0.5, alphaFloor: 8, frameOffsets: [{ frameId: "f02", offset: [3, -1] }] });
    expect(SpriteProcessing.safeParse(native).success).toBe(true);
    expect(SpriteProcessing.safeParse(loose).success).toBe(false);

    const strict = cleanProcessing({ ...loose, mode: "strict_pixel_art", alphaCeiling: 200, frameOffsets: [{ frameId: "f01", offset: [0, 0] }] } as SpriteProcessing);
    expect(strict).toEqual({ mode: "strict_pixel_art", scale: 0.5, gridCellPx: 4, paletteColors: 16 });
    expect(cleanProcessing({ mode: "automatic" })).toEqual({ mode: "automatic" });
  });
});
