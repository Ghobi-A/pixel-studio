import type { ClipPayload } from "@/contracts";
import { type LocalizedText, tx } from "@/i18n/locales";

/**
 * Pure frame-level animation rules: structural edits (duplicate, delete, move,
 * per-frame duration), pixel analysis (bounds, anchors, differences), loop
 * continuity, a motion/timing plan, ground/foot alignment and offline
 * in-between synthesis. Nothing here does I/O; images are RGBA8 cell buffers
 * of the clip's logical size. Integer translations only — no resampling — so
 * native resolution, palette and alpha are preserved.
 */

type Clip = ClipPayload;
type Frame = Clip["frames"][number];
export type Vec = [number, number];
export type Box = [number, number, number, number];

export class FrameEditError extends Error {
  constructor(
    readonly text: LocalizedText,
    readonly details: Record<string, unknown> = {},
  ) {
    super(text.en);
  }
}

// ---------------------------------------------------------------------------
// Structural edits
// ---------------------------------------------------------------------------

export type FrameEdit =
  | { op: "duplicate"; frameId: string; newFrameId?: string }
  | { op: "delete"; frameId: string; moveEventsTo?: string }
  | { op: "move"; frameId: string; toIndex: number }
  | { op: "set_duration"; frameId: string; durationMs: number };

/** `base` itself when free, else `base-2`, `base-3`… (`f02` → `f02-2`). */
export function uniqueFrameId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const id = `${base.slice(0, 120)}-${i}`;
    if (!taken.has(id)) return id;
  }
}

function indexOf(clip: Clip, frameId: string): number {
  const i = clip.frames.findIndex((f) => f.frameId === frameId);
  if (i < 0) throw new FrameEditError(tx(`O quadro ${frameId} não existe`, `Frame ${frameId} does not exist`), { frameId });
  return i;
}

/**
 * Applies edits in order. Event markers (Godot method-track events) stay on
 * their frames; deleting a frame that carries events requires `moveEventsTo`,
 * so no marker is ever dropped silently. Duplicates reuse the same pixels.
 */
export function applyFrameEdits(clip: Clip, edits: readonly FrameEdit[]): Clip {
  let frames: Frame[] = clip.frames.map((f) => ({ ...f }));
  let events = clip.events.map((e) => ({ ...e }));
  for (const edit of edits) {
    const current = { ...clip, frames, events };
    const i = indexOf(current, edit.frameId);
    if (edit.op === "duplicate") {
      const taken = new Set(frames.map((f) => f.frameId));
      const id = edit.newFrameId ?? uniqueFrameId(edit.frameId, taken);
      if (taken.has(id)) throw new FrameEditError(tx(`O quadro ${id} já existe`, `Frame ${id} already exists`), { frameId: id });
      frames = [...frames.slice(0, i + 1), { ...frames[i]!, frameId: id, sockets: frames[i]!.sockets.map((s) => ({ ...s })) }, ...frames.slice(i + 1)];
    } else if (edit.op === "delete") {
      if (frames.length === 1) throw new FrameEditError(tx("Um clipe precisa de pelo menos um quadro", "A clip needs at least one frame"));
      const carried = events.filter((e) => e.frameId === edit.frameId);
      if (carried.length > 0) {
        if (!edit.moveEventsTo) {
          throw new FrameEditError(tx(`O quadro ${edit.frameId} tem ${carried.length} evento(s); indique para qual quadro movê-los`, `Frame ${edit.frameId} has ${carried.length} event(s); say which frame to move them to`), {
            frameId: edit.frameId,
            eventIds: carried.map((e) => e.eventId),
          });
        }
        if (edit.moveEventsTo === edit.frameId) throw new FrameEditError(tx("Os eventos precisam ir para outro quadro", "Events must move to another frame"));
        indexOf(current, edit.moveEventsTo);
        events = events.map((e) => (e.frameId === edit.frameId ? { ...e, frameId: edit.moveEventsTo! } : e));
      }
      frames = frames.filter((_, j) => j !== i);
    } else if (edit.op === "move") {
      if (!Number.isInteger(edit.toIndex) || edit.toIndex < 0 || edit.toIndex >= frames.length) {
        throw new FrameEditError(tx(`Posição ${edit.toIndex} fora do clipe`, `Position ${edit.toIndex} is outside the clip`), { toIndex: edit.toIndex });
      }
      const [moved] = frames.splice(i, 1);
      frames.splice(edit.toIndex, 0, moved!);
      frames = [...frames];
    } else {
      if (!Number.isInteger(edit.durationMs) || edit.durationMs < 1 || edit.durationMs > 60_000) {
        throw new FrameEditError(tx("Duração deve ser um inteiro entre 1 e 60000 ms", "Duration must be an integer between 1 and 60000 ms"), { durationMs: edit.durationMs });
      }
      frames = frames.map((f, j) => (j === i ? { ...f, durationMs: edit.durationMs } : f));
    }
  }
  return { ...clip, frames, events };
}

// ---------------------------------------------------------------------------
// Pixel analysis
// ---------------------------------------------------------------------------

export interface FrameStats {
  frameId: string;
  opaquePixels: number;
  /** Tight opaque bounds `[x, y, w, h]`, or null for an empty frame. */
  bbox: Box | null;
  centroid: Vec | null;
  /**
   * Ground contact: mean x of the opaque pixels in the lowest rows of the
   * figure and the y of its lowest row. More stable than the box centre when a
   * weapon or effect extends sideways.
   */
  foot: Vec | null;
}

export function frameStats(frameId: string, rgba: ArrayLike<number>, width: number, height: number, alphaThreshold = 8): FrameStats {
  let n = 0;
  let sx = 0;
  let sy = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3]! <= alphaThreshold) continue;
      n++;
      sx += x;
      sy += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (n === 0) return { frameId, opaquePixels: 0, bbox: null, centroid: null, foot: null };
  const band = Math.max(1, Math.round((maxY - minY + 1) * 0.08));
  let fx = 0;
  let fn = 0;
  for (let y = maxY - band + 1; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (rgba[(y * width + x) * 4 + 3]! > alphaThreshold) {
        fx += x;
        fn++;
      }
    }
  }
  return {
    frameId,
    opaquePixels: n,
    bbox: [minX, minY, maxX - minX + 1, maxY - minY + 1],
    centroid: [sx / n, sy / n],
    foot: [fx / fn, maxY + 1],
  };
}

/**
 * Fraction (0–1) of the pixels covered by either frame whose colour or
 * coverage differs by more than `tolerance` per channel. 0 = identical.
 */
export function frameDifference(a: ArrayLike<number>, b: ArrayLike<number>, tolerance = 24, alphaThreshold = 8): number {
  let union = 0;
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    const oa = a[i + 3]! > alphaThreshold;
    const ob = b[i + 3]! > alphaThreshold;
    if (!oa && !ob) continue;
    union++;
    if (oa !== ob || Math.abs(a[i]! - b[i]!) > tolerance || Math.abs(a[i + 1]! - b[i + 1]!) > tolerance || Math.abs(a[i + 2]! - b[i + 2]!) > tolerance) changed++;
  }
  return union === 0 ? 0 : changed / union;
}

const dist = (a: Vec | null, b: Vec | null) => (a && b ? Math.hypot(a[0] - b[0], a[1] - b[1]) : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export interface Transition {
  from: string;
  to: string;
  difference: number;
  centroidShiftPx: number;
  footShiftPx: number;
}

export interface LoopReport {
  /** Only looping clips (loop / ping-pong) are checked for a seam. */
  checked: boolean;
  seamDifference: number;
  medianDifference: number;
  /** Seam difference over the median step; > 1.8 reads as a visible pop. */
  ratio: number;
  footJumpPx: number;
  ok: boolean;
  warnings: LocalizedText[];
}

export interface ClipAnalysis {
  frames: FrameStats[];
  transitions: Transition[];
  loop: LoopReport;
  alignment: { footSpreadXPx: number; groundSpreadYPx: number; pivot: Vec; warnings: LocalizedText[] };
}

export function analyzeFrames(clip: Clip, images: readonly ArrayLike<number>[]): ClipAnalysis {
  const [w, h] = clip.logicalSize;
  const stats = clip.frames.map((f, i) => frameStats(f.frameId, images[i]!, w, h));
  const transitions: Transition[] = [];
  for (let i = 1; i < stats.length; i++) {
    transitions.push({
      from: stats[i - 1]!.frameId,
      to: stats[i]!.frameId,
      difference: round2(frameDifference(images[i - 1]!, images[i]!)),
      centroidShiftPx: round2(dist(stats[i - 1]!.centroid, stats[i]!.centroid)),
      footShiftPx: round2(dist(stats[i - 1]!.foot, stats[i]!.foot)),
    });
  }
  const med = median(transitions.map((t) => t.difference));
  const looping = clip.playback === "loop" && stats.length > 1;
  const seam = looping ? frameDifference(images[images.length - 1]!, images[0]!) : 0;
  const footJump = looping ? dist(stats[stats.length - 1]!.foot, stats[0]!.foot) : 0;
  const ratio = med > 0 ? seam / med : seam > 0 ? Infinity : 0;
  const loopWarnings: LocalizedText[] = [];
  if (looping && ratio > 1.8) loopWarnings.push(tx(`A volta do último ao primeiro quadro muda ${round2(ratio)}× mais que um passo típico: o laço vai "pular"`, `The wrap from the last to the first frame changes ${round2(ratio)}× more than a typical step: the loop will pop`));
  if (looping && footJump > 3) loopWarnings.push(tx(`O pé salta ${round2(footJump)} px na volta do laço`, `The feet jump ${round2(footJump)} px at the loop seam`));
  const feet = stats.map((s) => s.foot).filter((v): v is Vec => v !== null);
  const spread = (k: 0 | 1) => (feet.length ? Math.max(...feet.map((v) => v[k])) - Math.min(...feet.map((v) => v[k])) : 0);
  const pivot = clip.pivot as Vec;
  const alignWarnings: LocalizedText[] = [];
  const groundOff = feet.filter((v) => Math.abs(v[1] - pivot[1]) > 2).length;
  if (groundOff > 0) alignWarnings.push(tx(`${groundOff} quadro(s) não tocam a linha do chão do pivô (y=${pivot[1]})`, `${groundOff} frame(s) do not touch the pivot ground line (y=${pivot[1]})`));
  return {
    frames: stats,
    transitions,
    loop: { checked: looping, seamDifference: round2(seam), medianDifference: round2(med), ratio: Number.isFinite(ratio) ? round2(ratio) : 999, footJumpPx: round2(footJump), ok: loopWarnings.length === 0, warnings: loopWarnings },
    alignment: { footSpreadXPx: round2(spread(0)), groundSpreadYPx: round2(spread(1)), pivot, warnings: alignWarnings },
  };
}

// ---------------------------------------------------------------------------
// Motion and timing plan
// ---------------------------------------------------------------------------

export interface TimingSuggestion {
  afterFrameId: string;
  beforeFrameId: string;
  /** Offline in-betweens that keep the pose (translation only). */
  localInbetweens: number;
  /** The pose itself changes a lot: only an AI in-between (or RIFE) can add a new pose here. */
  poseChange: boolean;
  reason: LocalizedText;
}

export interface TimingPlan {
  totalMs: number;
  averageFps: number;
  suggestions: TimingSuggestion[];
  holds: { frameId: string; fromMs: number; toMs: number; reason: LocalizedText }[];
  /** Durations after applying the holds while keeping the total length. */
  proposedDurationsMs: number[];
}

/**
 * A motion and timing plan from the analysis: where large translations need
 * offline in-betweens (`maxStepPx` per step), where the pose changes too much
 * for anything but a generated in-between, and a hold on the strongest
 * change (the impact) with the time taken evenly from the other frames, so the
 * clip length is unchanged.
 */
export function timingPlan(clip: Clip, analysis: ClipAnalysis, opts: { maxStepPx?: number; poseChangeAbove?: number; impactHold?: number } = {}): TimingPlan {
  const maxStep = opts.maxStepPx ?? 12;
  const poseAbove = opts.poseChangeAbove ?? 0.55;
  const durations = clip.frames.map((f) => f.durationMs);
  const total = durations.reduce((a, b) => a + b, 0);
  const suggestions: TimingSuggestion[] = [];
  for (const t of analysis.transitions) {
    const shift = Math.max(t.centroidShiftPx, t.footShiftPx);
    const local = Math.min(3, Math.max(0, Math.ceil(shift / maxStep) - 1));
    const pose = t.difference > poseAbove;
    if (local === 0 && !pose) continue;
    suggestions.push({
      afterFrameId: t.from,
      beforeFrameId: t.to,
      localInbetweens: local,
      poseChange: pose,
      reason: pose
        ? tx(`${Math.round(t.difference * 100)}% dos pixels mudam: troca de pose; um intermediário gerado (IA) dá a transição mais suave`, `${Math.round(t.difference * 100)}% of the pixels change: a pose change; a generated (AI) in-between gives the smoothest transition`)
        : tx(`Deslocamento de ${shift} px num passo; ${local} intermediário(s) por translação o suavizam`, `A ${shift} px move in one step; ${local} translation in-between(s) smooth it`),
    });
  }
  const holds: TimingPlan["holds"] = [];
  const proposed = [...durations];
  const hold = opts.impactHold ?? 1.5;
  if (analysis.transitions.length > 1 && durations.length > 2 && hold > 1) {
    const strongest = analysis.transitions.reduce((best, t) => (t.difference > best.difference ? t : best));
    const k = clip.frames.findIndex((f) => f.frameId === strongest.to);
    const extra = Math.round(durations[k]! * (hold - 1));
    const others = durations.map((d, i) => (i === k ? 0 : d));
    const pool = others.reduce((a, b) => a + b, 0);
    // Take the extra time proportionally from the other frames, never below 1 ms.
    let taken = 0;
    for (let i = 0; i < proposed.length; i++) {
      if (i === k) continue;
      const cut = Math.min(proposed[i]! - 1, Math.floor((extra * others[i]!) / pool));
      proposed[i] = proposed[i]! - cut;
      taken += cut;
    }
    proposed[k] = durations[k]! + taken;
    if (taken > 0) holds.push({ frameId: strongest.to, fromMs: durations[k]!, toMs: proposed[k]!, reason: tx("Maior mudança do clipe (impacto): segurar o quadro dá peso ao golpe", "Largest change in the clip (impact): holding the frame gives the hit weight") });
  }
  return { totalMs: total, averageFps: round2((durations.length * 1000) / total), suggestions, holds, proposedDurationsMs: proposed };
}

// ---------------------------------------------------------------------------
// Alignment and pixel synthesis (integer translations only)
// ---------------------------------------------------------------------------

export type AlignMode = "ground" | "foot" | "both";

/** Per-frame integer shift that puts each frame's ground contact on the pivot. Empty frames do not move. */
export function alignmentShifts(stats: readonly FrameStats[], pivot: Vec, mode: AlignMode): Vec[] {
  return stats.map((s) => {
    if (!s.foot) return [0, 0];
    const dx = mode === "ground" ? 0 : Math.round(pivot[0] - s.foot[0]);
    const dy = mode === "foot" ? 0 : Math.round(pivot[1] - s.foot[1]);
    return [dx, dy];
  });
}

/** Translates an RGBA cell by whole pixels; returns the image and how many opaque pixels fell outside. */
export function translate(rgba: ArrayLike<number>, width: number, height: number, [dx, dy]: Vec): { data: Uint8Array; clipped: number } {
  const out = new Uint8Array(width * height * 4);
  let clipped = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      if (rgba[s + 3] === 0) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
        clipped++;
        continue;
      }
      const d = (ny * width + nx) * 4;
      out[d] = rgba[s]!;
      out[d + 1] = rgba[s + 1]!;
      out[d + 2] = rgba[s + 2]!;
      out[d + 3] = rgba[s + 3]!;
    }
  }
  return { data: out, clipped };
}

export type InbetweenEngine = "shift" | "blend";

/**
 * Offline in-between at time `t` (0 < t < 1) between two cells.
 * - `shift`: the nearer key, moved by its share of the anchor motion. Pixels
 *   are copied unchanged, so identity, palette, weapon geometry and alpha are
 *   exact; it smooths travel, not pose.
 * - `blend`: both keys moved towards each other and cross-faded with
 *   premultiplied alpha. Good for soft effects (fire, glow); on a figure it
 *   reads as a ghosted double image, so it is never the default.
 */
export function inbetween(a: ArrayLike<number>, b: ArrayLike<number>, width: number, height: number, anchorA: Vec | null, anchorB: Vec | null, t: number, engine: InbetweenEngine): Uint8Array {
  const d: Vec = anchorA && anchorB ? [anchorB[0] - anchorA[0], anchorB[1] - anchorA[1]] : [0, 0];
  const sa: Vec = [Math.round(d[0] * t), Math.round(d[1] * t)];
  const sb: Vec = [Math.round(-d[0] * (1 - t)), Math.round(-d[1] * (1 - t))];
  if (engine === "shift") return t < 0.5 ? translate(a, width, height, sa).data : translate(b, width, height, sb).data;
  const A = translate(a, width, height, sa).data;
  const B = translate(b, width, height, sb).data;
  const out = new Uint8Array(A.length);
  for (let i = 0; i < out.length; i += 4) {
    const aa = (A[i + 3]! / 255) * (1 - t);
    const ab = (B[i + 3]! / 255) * t;
    const alpha = aa + ab;
    if (alpha <= 0) continue;
    for (let c = 0; c < 3; c++) out[i + c] = Math.round((A[i + c]! * aa + B[i + c]! * ab) / alpha);
    out[i + 3] = Math.round(Math.min(1, alpha) * 255);
  }
  return out;
}

/** Splits `durationMs` into `parts` integer durations (≥1 ms) that sum to it, larger parts first. */
export function splitDuration(durationMs: number, parts: number): number[] {
  if (parts < 1 || durationMs < parts) throw new FrameEditError(tx(`${durationMs} ms não se dividem em ${parts} quadros`, `${durationMs} ms cannot be split into ${parts} frames`), { durationMs, parts });
  const base = Math.floor(durationMs / parts);
  return Array.from({ length: parts }, (_, i) => base + (i < durationMs - base * parts ? 1 : 0));
}
