"use client";

import { type ProcessingMode, PROMPT_STYLE_PRESETS, type PromptStyle, type PromptStyleInput, type SpriteProcessing } from "@/contracts/sprite-processing";
import type { ProcessingRecommendation } from "@/domain/animation/processing";
import { useMessages, useText } from "@/i18n/client";
import { animationMessages } from "@/i18n/messages/animation";

/**
 * Processing mode, prompt style and sheet grid for the sheet route. The
 * recommendation (native detail for imported or high-resolution bases) is shown
 * with a one-click button; nothing is switched on the artist's behalf.
 */

export const MODES: ProcessingMode[] = ["automatic", "native_detail", "strict_pixel_art"];

const num = (v: string): number | undefined => (v.trim() === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

/** Drops options that do not apply to the mode, so the server never sees an invalid combination. */
export function cleanProcessing(p: SpriteProcessing): SpriteProcessing {
  const out: SpriteProcessing = { mode: p.mode };
  if (p.scale !== undefined) out.scale = p.scale;
  if (p.frameOffsets?.length) out.frameOffsets = p.frameOffsets.filter((f) => f.offset[0] || f.offset[1]);
  if (!out.frameOffsets?.length) delete out.frameOffsets;
  if (p.mode === "strict_pixel_art") {
    if (p.gridCellPx !== undefined) out.gridCellPx = p.gridCellPx;
    if (p.paletteColors !== undefined) out.paletteColors = p.paletteColors;
  }
  if (p.mode === "native_detail") {
    if (p.alphaFloor !== undefined) out.alphaFloor = p.alphaFloor;
    if (p.alphaCeiling !== undefined) out.alphaCeiling = p.alphaCeiling;
  }
  return out;
}

export function ProcessingFields({ value, onChange, recommendation, compact = false }: {
  value: SpriteProcessing;
  onChange: (p: SpriteProcessing) => void;
  recommendation?: ProcessingRecommendation | null;
  compact?: boolean;
}) {
  const t = useMessages(animationMessages).processing;
  const text = useText();
  const set = (patch: Partial<SpriteProcessing>) => onChange({ ...value, ...patch });
  return (
    <fieldset className="processing-fields">
      <legend>{t.label}</legend>
      <div className="row">
        <label>
          {t.label}
          <select aria-label={t.label} value={value.mode} onChange={(e) => set({ mode: e.target.value as ProcessingMode })}>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {t.modes[m]}
              </option>
            ))}
          </select>
        </label>
        {value.mode === "strict_pixel_art" && (
          <>
            <label>
              {t.gridCell}
              <input type="number" min={1} max={64} step={0.1} value={value.gridCellPx ?? ""} onChange={(e) => set({ gridCellPx: num(e.target.value) })} />
            </label>
            <label>
              {t.paletteColors}
              <input type="number" min={2} max={256} value={value.paletteColors ?? ""} onChange={(e) => set({ paletteColors: num(e.target.value) })} />
            </label>
          </>
        )}
        {value.mode === "native_detail" && !compact && (
          <>
            <label>
              {t.alphaFloor}
              <input type="number" min={1} max={128} value={value.alphaFloor ?? ""} placeholder="16" onChange={(e) => set({ alphaFloor: num(e.target.value) })} />
            </label>
            <label>
              {t.alphaCeiling}
              <input type="number" min={129} max={255} value={value.alphaCeiling ?? ""} placeholder="240" onChange={(e) => set({ alphaCeiling: num(e.target.value) })} />
            </label>
          </>
        )}
        {!compact && (
          <label>
            {t.scale}
            <input type="number" min={0.05} max={16} step={0.01} value={value.scale ?? ""} onChange={(e) => set({ scale: num(e.target.value) })} />
          </label>
        )}
      </div>
      <p className="small muted">{t.help[value.mode]}</p>
      {recommendation && recommendation.mode !== value.mode && (
        <p className="small recommendation" role="note">
          {t.recommended(t.modes[recommendation.mode], text(recommendation.reason))}{" "}
          <button type="button" className="secondary" onClick={() => onChange({ mode: recommendation.mode })}>
            {t.useRecommended}
          </button>
        </p>
      )}
    </fieldset>
  );
}

type StyleKey = Exclude<keyof PromptStyle, "preset" | "outline">;
const STYLE_OPTIONS: Record<StyleKey, string[]> = {
  lighting: ["project", "match_reference", "N", "NE", "E", "SE", "S", "SW", "W", "NW"],
  palette: ["project", "match_reference", "unrestricted"],
  detail: ["project", "low", "medium", "high"],
  shading: ["project", "flat", "simple", "rich"],
  perspective: ["project", "side", "three_quarter", "match_reference"],
  stylePreservation: ["balanced", "strict"],
};

/** `null` = no prompt style: the historical prompt, unchanged. */
export function PromptStyleFields({ value, onChange }: { value: PromptStyleInput | null; onChange: (v: PromptStyleInput | null) => void }) {
  const t = useMessages(animationMessages).promptStyle;
  const resolved: PromptStyle | null = value ? ({ ...PROMPT_STYLE_PRESETS[value.preset], ...value } as PromptStyle) : null;
  const label = (v: string) => (t.values as Record<string, string>)[v] ?? v;
  const outlineValue = resolved ? (typeof resolved.outline === "object" ? `dark:${resolved.outline.dark}` : resolved.outline) : "";
  return (
    <fieldset className="prompt-style-fields">
      <legend>{t.label}</legend>
      <div className="row">
        <label>
          {t.label}
          <select aria-label={t.label} value={value?.preset ?? "legacy"} onChange={(e) => onChange(e.target.value === "legacy" ? null : { preset: e.target.value as PromptStyle["preset"] })}>
            <option value="legacy">{t.presets.legacy}</option>
            <option value="pixel_art">{t.presets.pixel_art}</option>
            <option value="hd_jrpg">{t.presets.hd_jrpg}</option>
          </select>
        </label>
        {resolved && (
          <>
            <label>
              {t.outline}
              <select
                value={outlineValue}
                onChange={(e) => {
                  const v = e.target.value;
                  onChange({ ...value!, outline: v.startsWith("dark:") ? { dark: Number(v.slice(5)) } : (v as "project" | "match_reference" | "none") });
                }}
              >
                {["project", "match_reference", "none"].map((v) => (
                  <option key={v} value={v}>
                    {label(v)}
                  </option>
                ))}
                {[1, 2, 3].map((n) => (
                  <option key={n} value={`dark:${n}`}>
                    {t.outlinePx(n)}
                  </option>
                ))}
              </select>
            </label>
            {(Object.keys(STYLE_OPTIONS) as StyleKey[]).map((key) => (
              <label key={key}>
                {t[key]}
                <select value={String(resolved[key])} onChange={(e) => onChange({ ...value!, [key]: e.target.value } as PromptStyleInput)}>
                  {STYLE_OPTIONS[key].map((v) => (
                    <option key={v} value={v}>
                      {label(v)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </>
        )}
      </div>
    </fieldset>
  );
}

export function SheetGridFields({ value, onChange }: { value: { columns: number; rows: number } | null; onChange: (v: { columns: number; rows: number } | null) => void }) {
  const t = useMessages(animationMessages).processing;
  const clamp = (v: string) => Math.max(1, Math.min(8, Math.round(Number(v) || 1)));
  return (
    <div className="row">
      <label>
        {t.grid}
        <select value={value ? "custom" : "auto"} onChange={(e) => onChange(e.target.value === "auto" ? null : { columns: 3, rows: 2 })}>
          <option value="auto">{t.autoGrid}</option>
          <option value="custom">
            {t.columns} × {t.rows}
          </option>
        </select>
      </label>
      {value && (
        <>
          <label>
            {t.columns}
            <input type="number" min={1} max={8} value={value.columns} onChange={(e) => onChange({ ...value, columns: clamp(e.target.value) })} />
          </label>
          <label>
            {t.rows}
            <input type="number" min={1} max={8} value={value.rows} onChange={(e) => onChange({ ...value, rows: clamp(e.target.value) })} />
          </label>
        </>
      )}
    </div>
  );
}
