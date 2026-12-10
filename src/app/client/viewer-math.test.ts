import { describe, expect, it } from "vitest";
import { alphaBounds, clampZoom, downloadName, fitZoom, frameStartMs, MAX_ZOOM, MIN_ZOOM, stepZoom, zoomAround } from "./viewer-math";

describe("viewer math", () => {
  it("fits small sprites to large viewports with whole-number zoom instead of 1×", () => {
    // A 256×224 frame on a 1600×1000 stage fills it at 4×, not a tiny 1× preview.
    expect(fitZoom([256, 224], [1600, 1000])).toBe(4);
    expect(fitZoom([32, 32], [2560, 1300], 0)).toBe(40);
  });

  it("shrinks large raw images below 1× with the exact ratio", () => {
    expect(fitZoom([2000, 1000], [1000, 1000], 0)).toBeCloseTo(0.5);
    expect(fitZoom([0, 10], [100, 100])).toBe(1);
    expect(fitZoom([100, 100], [0, 0])).toBe(MIN_ZOOM);
  });

  it("clamps and steps zoom along the ladder", () => {
    expect(clampZoom(1000)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(stepZoom(1, 1)).toBe(1.5);
    expect(stepZoom(3.4, -1)).toBe(3);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it("keeps the point under the cursor fixed while zooming", () => {
    const pan = zoomAround([10, -20], 2, 4, [100, 50]);
    // Artwork point under the anchor: (anchor − pan) / zoom must be equal before and after.
    expect([(100 - 10) / 2, (50 + 20) / 2]).toEqual([(100 - pan[0]) / 4, (50 - pan[1]) / 4]);
  });

  it("measures the opaque bounding box", () => {
    const w = 4;
    const h = 3;
    const rgba = new Uint8ClampedArray(w * h * 4);
    rgba[(1 * w + 1) * 4 + 3] = 255;
    rgba[(2 * w + 2) * 4 + 3] = 10;
    expect(alphaBounds(rgba, w, h)).toEqual([1, 1, 2, 2]);
    expect(alphaBounds(rgba, w, h, 20)).toEqual([1, 1, 1, 1]);
    expect(alphaBounds(new Uint8ClampedArray(16), 2, 2)).toBeNull();
  });

  it("computes frame start times and safe download names", () => {
    expect(frameStartMs([80, 120, 40], 2)).toBe(200);
    expect(frameStartMs([80], 5)).toBe(80);
    expect(downloadName("Kai Warrior · Ataque é", 2, "sheet", "png")).toBe("kai-warrior-ataque-e-r2-sheet.png");
    expect(downloadName("···", 1, "", "gif")).toBe("artwork-r1.gif");
  });
});
