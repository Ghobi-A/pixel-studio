import type { BasePayload, ProcessingMode } from "@/contracts";
import { type LocalizedText, tx } from "@/i18n/locales";

/** Largest side of the standard square creation presets (16–64 px); larger bases are high-resolution. */
export const PIXEL_ART_PRESET_MAX = 64;

export interface ProcessingRecommendation {
  mode: ProcessingMode;
  reason: LocalizedText;
}

/**
 * Processing mode recommended for clips of a base. High-resolution or repository-imported bases
 * (e.g. 256×224 JRPG battlers) should keep native detail; this is only a recommendation, shown to
 * the artist — project settings and the chosen mode are never changed silently.
 */
export function recommendProcessing(base: { payload: Pick<BasePayload, "logicalSize">; technicalReport: unknown }): ProcessingRecommendation {
  const [w, h] = base.payload.logicalSize;
  const imported = Boolean((base.technicalReport as { repositoryImport?: unknown } | null)?.repositoryImport);
  if (imported) {
    return { mode: "native_detail", reason: tx(`Base importada de repositório (${w}×${h}): preserve o detalhe nativo em vez de reduzir a uma grade de pixel art`, `Base imported from a repository (${w}×${h}): preserve native detail instead of reducing to a pixel-art grid`) };
  }
  if (Math.max(w, h) > PIXEL_ART_PRESET_MAX) {
    return { mode: "native_detail", reason: tx(`Base de alta resolução (${w}×${h}): preserve o detalhe nativo`, `High-resolution base (${w}×${h}): preserve native detail`) };
  }
  return { mode: "automatic", reason: tx(`Base de ${w}×${h}: pixel art convencional`, `${w}×${h} base: conventional pixel art`) };
}
