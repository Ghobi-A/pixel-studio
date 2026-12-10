import { z } from "zod";
import { Id, Offset } from "./common";
import { Direction } from "./projection";

/**
 * Processing modes for a generated frame sheet (generic image route).
 *
 * - `automatic`: the historical Pixel Studio pipeline, unchanged. The apparent
 *   pixel grid is detected (`unzoom`), alpha is binarised and the common scale
 *   uses block majority / nearest neighbour. Absent `processing` means this.
 * - `native_detail`: for high-resolution sprites (e.g. 256×224 JRPG battlers).
 *   No grid reduction and no palette quantisation; the sheet is sliced at the
 *   resolution the provider returned, scaled once with Lanczos on premultiplied
 *   alpha, and partial alpha (glow, anti-aliased edges) is kept. Only alpha
 *   below `alphaFloor` (haze) becomes transparent and alpha from `alphaCeiling`
 *   up (provider matte) becomes opaque.
 * - `strict_pixel_art`: conventional low-resolution pixel art. Grid detection
 *   measures agreement only where there is art (transparent background no
 *   longer "proves" a coarse grid), `gridCellPx` forces a manual grid,
 *   `paletteColors` reduces every frame to one shared palette; scaling stays
 *   block majority / nearest neighbour with binary alpha.
 *
 * `scale` and `frameOffsets` are manual review adjustments valid in any mode.
 */
export const ProcessingMode = z.enum(["automatic", "native_detail", "strict_pixel_art"]);
export type ProcessingMode = z.infer<typeof ProcessingMode>;

export const NATIVE_ALPHA_FLOOR = 16;
export const NATIVE_ALPHA_CEILING = 240;

export const SpriteProcessing = z
  .strictObject({
    mode: ProcessingMode,
    /** Strict only: grid cell in pixels of the received image, instead of detection. */
    gridCellPx: z.number().min(1).max(64).optional(),
    /** Strict only: deliberate reduction to one palette shared by every frame. */
    paletteColors: z.number().int().min(2).max(256).optional(),
    /** Common scale received → cell, instead of the measured median height. */
    scale: z.number().min(0.05).max(16).optional(),
    /** Manual alignment per frame, in cell pixels (added after ground anchoring). */
    frameOffsets: z.array(z.strictObject({ frameId: Id, offset: Offset })).max(64).optional(),
    /** Native only: alpha below becomes transparent. */
    alphaFloor: z.number().int().min(1).max(128).optional(),
    /** Native only: alpha from here up becomes opaque. */
    alphaCeiling: z.number().int().min(129).max(255).optional(),
  })
  .superRefine((p, ctx) => {
    if (p.mode !== "strict_pixel_art") {
      for (const key of ["gridCellPx", "paletteColors"] as const) {
        if (p[key] !== undefined) ctx.addIssue({ code: "custom", message: `${key} applies only to strict_pixel_art`, path: [key] });
      }
    }
    if (p.mode !== "native_detail") {
      for (const key of ["alphaFloor", "alphaCeiling"] as const) {
        if (p[key] !== undefined) ctx.addIssue({ code: "custom", message: `${key} applies only to native_detail`, path: [key] });
      }
    }
    const ids = (p.frameOffsets ?? []).map((f) => f.frameId);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "Repeated frame in frameOffsets", path: ["frameOffsets"] });
  });
export type SpriteProcessing = z.infer<typeof SpriteProcessing>;

/**
 * Prompt style for frame sheets drawn by a generic route. `project` keeps the
 * sentence the project style produces today (1 px dark outline, light from the
 * style direction); `match_reference` asks the model to copy what image 1 does.
 * Absent `promptStyle` = the historical prompt, byte for byte.
 */
export const PromptStylePreset = z.enum(["pixel_art", "hd_jrpg"]);
export type PromptStylePreset = z.infer<typeof PromptStylePreset>;

export const PromptStyle = z.strictObject({
  preset: PromptStylePreset,
  outline: z.union([z.enum(["project", "match_reference", "none"]), z.strictObject({ dark: z.number().int().min(1).max(8) })]),
  lighting: z.union([z.enum(["project", "match_reference"]), Direction]),
  palette: z.enum(["project", "match_reference", "unrestricted"]),
  detail: z.enum(["project", "low", "medium", "high"]),
  shading: z.enum(["project", "flat", "simple", "rich"]),
  perspective: z.enum(["project", "side", "three_quarter", "match_reference"]),
  stylePreservation: z.enum(["balanced", "strict"]),
});
export type PromptStyle = z.infer<typeof PromptStyle>;

/** Defaults per preset; a partial `promptStyle` input is completed from these before the plan is frozen. */
export const PROMPT_STYLE_PRESETS: Record<PromptStylePreset, PromptStyle> = {
  pixel_art: { preset: "pixel_art", outline: "project", lighting: "project", palette: "project", detail: "project", shading: "project", perspective: "project", stylePreservation: "balanced" },
  hd_jrpg: { preset: "hd_jrpg", outline: "match_reference", lighting: "match_reference", palette: "match_reference", detail: "high", shading: "rich", perspective: "match_reference", stylePreservation: "strict" },
};

export const PromptStyleInput = PromptStyle.partial().extend({ preset: PromptStylePreset });
export type PromptStyleInput = z.infer<typeof PromptStyleInput>;

export function resolvePromptStyle(input: PromptStyleInput): PromptStyle {
  const defaults = PROMPT_STYLE_PRESETS[input.preset];
  return Object.fromEntries(Object.keys(defaults).map((k) => [k, (input as Record<string, unknown>)[k] ?? (defaults as Record<string, unknown>)[k]])) as PromptStyle;
}
