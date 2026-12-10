import { z } from "zod";
import type { ClipPayload } from "@/contracts";
import { DurationMs, Id, Slug } from "@/contracts/common";
import { canonicalDigest } from "@/domain/canonical-json";
import {
  type AlignMode,
  alignmentShifts,
  analyzeFrames,
  applyFrameEdits,
  type ClipAnalysis,
  FrameEditError,
  frameStats,
  inbetween,
  splitDuration,
  timingPlan,
  translate,
  uniqueFrameId,
  type Vec,
} from "@/domain/animation/frame-ops";
import { tx } from "@/i18n/locales";
import { type BlobRecord, listRevisions, publishRevision, type PublishFile, type RevisionView } from "../catalog/catalog";
import { DomainFailure } from "../errors";
import { decodePng, encodePngDeflate } from "../equipment/png";
import { mustBlob } from "../jobs/handlers/pipelines/shared";
import type { Studio } from "../studio";
import { loadClip } from "./base";
import { runInterpolator } from "./interpolator";

/**
 * Local, non-destructive frame tools for clip revisions: analysis (bounds,
 * ground contact, step differences, loop seam) with a motion/timing plan,
 * structural edits, ground/foot alignment and offline in-betweens. Every
 * change publishes a NEW candidate revision with the source as predecessor;
 * approved revisions are never modified, and no provider is called.
 *
 * `requestKey` makes a publish idempotent: the same key with the same request
 * returns the revision it produced; with a different request it is refused.
 */

type Payload = ClipPayload;

export interface Loaded {
  revision: RevisionView;
  asset: ReturnType<typeof loadClip>["asset"];
  payload: Payload;
  /** Cell-sized RGBA of one layer of one frame (layer drawn at its offset). */
  layer: (frame: number, layer: number) => Uint8Array;
  /** Cell-sized RGBA of a frame, its layers drawn back to front. */
  composed: (frame: number) => Uint8Array;
}

export async function loadClipPixels(studio: Studio, projectId: string, clipRevisionId: string): Promise<Loaded> {
  const { revision, asset, payload } = loadClip(studio.db, projectId, clipRevisionId);
  const [w, h] = payload.logicalSize;
  const decoded = new Map<string, { width: number; height: number; data: Uint8Array }>();
  for (const key of new Set(payload.frames.flatMap((f) => f.layers.map((l) => l.fileId)))) {
    const file = revision.files.find((f) => f.fileKey === key);
    if (!file) throw new DomainFailure("not_found", tx(`Arquivo ${key} ausente da revisão`, `File ${key} is missing from the revision`));
    decoded.set(key, decodePng(await studio.blobs.read(file.sha256)));
  }
  const layer = (fi: number, li: number) => {
    const l = payload.frames[fi]!.layers[li]!;
    const src = decoded.get(l.fileId)!;
    const out = new Uint8Array(w * h * 4);
    const [rx, ry, rw, rh] = l.rect;
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const s = ((ry + y) * src.width + rx + x) * 4;
        const d = ((l.offset[1] + y) * w + l.offset[0] + x) * 4;
        out.set(src.data.subarray(s, s + 4), d);
      }
    }
    return out;
  };
  const composed = (fi: number) => {
    const out = new Uint8Array(w * h * 4);
    payload.frames[fi]!.layers.forEach((_, li) => {
      const px = layer(fi, li);
      for (let i = 0; i < out.length; i += 4) {
        const a = px[i + 3]! / 255;
        if (a === 0) continue;
        const b = out[i + 3]! / 255;
        const o = a + b * (1 - a);
        for (let c = 0; c < 3; c++) out[i + c] = Math.round((px[i + c]! * a + out[i + c]! * b * (1 - a)) / o);
        out[i + 3] = Math.round(o * 255);
      }
    });
    return out;
  };
  return { revision, asset, payload, layer, composed };
}

function fail(err: unknown): never {
  if (err instanceof FrameEditError) throw new DomainFailure("validation_failed", err.text, err.details);
  throw err;
}

// ---------------------------------------------------------------------------
// Analysis and planning
// ---------------------------------------------------------------------------

export const AnalyzeInput = z.strictObject({
  clipRevisionId: Id,
  /** Largest translation per step before offline in-betweens are suggested. */
  maxStepPx: z.number().int().min(1).max(256).default(12),
  /** Hold factor for the strongest change (impact); 1 = no hold. */
  impactHold: z.number().min(1).max(4).default(1.5),
  /** Analyse only this layer (e.g. `body` without the VFX layer); default all layers. */
  partId: Slug.optional(),
});

export async function analyzeClip(studio: Studio, projectId: string, raw: z.input<typeof AnalyzeInput>): Promise<{ revisionId: string; analysis: ClipAnalysis; plan: ReturnType<typeof timingPlan>; layers: string[] }> {
  const input = AnalyzeInput.parse(raw);
  const c = await loadClipPixels(studio, projectId, input.clipRevisionId);
  const images = c.payload.frames.map((f, i) => (input.partId ? layerOf(c, i, input.partId) : c.composed(i)));
  const analysis = analyzeFrames(c.payload, images);
  return {
    revisionId: c.revision.id,
    analysis,
    plan: timingPlan(c.payload, analysis, { maxStepPx: input.maxStepPx, impactHold: input.impactHold }),
    layers: [...new Set(c.payload.frames.flatMap((f) => f.layers.map((l) => l.partId)))],
  };
}

function layerOf(c: Loaded, fi: number, partId: string): Uint8Array {
  const li = c.payload.frames[fi]!.layers.findIndex((l) => l.partId === partId);
  const [w, h] = c.payload.logicalSize;
  return li < 0 ? new Uint8Array(w * h * 4) : c.layer(fi, li);
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

const RequestKey = z.string().trim().min(8).max(200).optional();

function reusedRevision(studio: Studio, projectId: string, assetId: string, operation: string, key: string | undefined, digest: string): RevisionView | null {
  if (!key) return null;
  for (const r of listRevisions(studio.db, projectId, assetId)) {
    const report = (r.technicalReport ?? {}) as { operation?: string; requestKey?: string; requestDigest?: string };
    if (report.requestKey !== key) continue;
    if (report.operation !== operation || report.requestDigest !== digest) {
      throw new DomainFailure("idempotency_conflict", tx("Esta chave de pedido já foi usada para outro pedido", "This request key was already used for a different request"), { revisionId: r.id });
    }
    return r;
  }
  return null;
}

async function storeFrame(studio: Studio, data: Uint8Array, width: number, height: number): Promise<BlobRecord> {
  const stored = await studio.blobs.putBytes(encodePngDeflate({ width, height, data }));
  return { sha256: stored.sha256, bytes: stored.bytes, mime: "image/png", modality: "raster", metadata: { width, height } };
}

function publishCandidate(studio: Studio, projectId: string, c: Pick<Loaded, "revision" | "asset">, payload: Payload, extra: PublishFile[], report: Record<string, unknown>): RevisionView {
  const used = new Set(payload.frames.flatMap((f) => f.layers.map((l) => l.fileId)));
  // Keep the source's frame files that are still cited plus every non-frame file (raw sheet, strip…).
  const kept = c.revision.files
    .filter((f) => (f.role !== "frame" || used.has(f.fileKey)) && f.fileKey !== "strip")
    .map((f) => ({ fileKey: f.fileKey, role: f.role, idx: f.idx, blob: mustBlob(studio.db, f.sha256) }));
  const maxIdx = Math.max(-1, ...kept.filter((f) => f.role === "frame").map((f) => f.idx));
  const files = [...kept, ...extra.map((f, i) => ({ ...f, idx: maxIdx + 1 + i }))];
  return publishRevision(studio.db, studio.clock, {
    projectId,
    assetId: c.asset.id,
    origin: "edit",
    styleRevisionId: c.revision.styleRevisionId,
    predecessorId: c.revision.id,
    payload,
    files,
    edges: [{ toRevisionId: c.revision.id, role: "source", ordinal: 0, runtime: false }],
    technicalReport: { generated: false, providerCalls: 0, sourceRevisionId: c.revision.id, sourceRevisionNumber: c.revision.number, ...carriedReport(c.revision), ...report },
  });
}

/** Provenance worth keeping across local edits (route, base and the original generation job). */
function carriedReport(revision: RevisionView): Record<string, unknown> {
  const r = (revision.technicalReport ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["baseRevisionId", "routeLabel", "strategy", "processing"]) if (r[k] !== undefined) out[k] = r[k];
  if (typeof r.generationJobId === "string") out.generationJobId = r.generationJobId;
  return out;
}

// ---------------------------------------------------------------------------
// Structural edits
// ---------------------------------------------------------------------------

const FrameEditSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("duplicate"), frameId: Id, newFrameId: Id.optional() }),
  z.strictObject({ op: z.literal("delete"), frameId: Id, moveEventsTo: Id.optional() }),
  z.strictObject({ op: z.literal("move"), frameId: Id, toIndex: z.number().int().min(0).max(255) }),
  z.strictObject({ op: z.literal("set_duration"), frameId: Id, durationMs: DurationMs }),
]);

export const EditFramesInput = z.strictObject({
  clipRevisionId: Id,
  edits: z.array(FrameEditSchema).min(1).max(64),
  playback: z.enum(["loop", "once", "ping_pong"]).optional(),
  requestKey: RequestKey,
});

export async function editClipFrames(studio: Studio, projectId: string, raw: z.input<typeof EditFramesInput>) {
  const input = EditFramesInput.parse(raw);
  const { revision, asset, payload } = loadClip(studio.db, projectId, input.clipRevisionId);
  const digest = canonicalDigest({ ...input, requestKey: null });
  const reused = reusedRevision(studio, projectId, asset.id, "edit_frames", input.requestKey, digest);
  if (reused) return { revision: reused, reused: true };
  let next: Payload;
  try {
    next = applyFrameEdits(payload, input.edits);
  } catch (err) {
    fail(err);
  }
  if (input.playback) next = { ...next, playback: input.playback };
  const created = publishCandidate(studio, projectId, { revision, asset }, next, [], {
    operation: "edit_frames",
    edits: input.edits,
    frameIds: { from: payload.frames.map((f) => f.frameId), to: next.frames.map((f) => f.frameId) },
    durationsMs: { from: payload.frames.map((f) => f.durationMs), to: next.frames.map((f) => f.durationMs) },
    requestKey: input.requestKey ?? null,
    requestDigest: digest,
  });
  return { revision: created, reused: false };
}

// ---------------------------------------------------------------------------
// Alignment
// ---------------------------------------------------------------------------

export const AlignInput = z.strictObject({
  clipRevisionId: Id,
  mode: z.enum(["ground", "foot", "both"]).default("ground"),
  /** Layer whose ground contact is measured (the character); every layer moves together. Default: all layers. */
  anchorPartId: Slug.optional(),
  requestKey: RequestKey,
});

export async function alignClip(studio: Studio, projectId: string, raw: z.input<typeof AlignInput>) {
  const input = AlignInput.parse(raw);
  const c = await loadClipPixels(studio, projectId, input.clipRevisionId);
  const digest = canonicalDigest({ ...input, requestKey: null });
  const reused = reusedRevision(studio, projectId, c.asset.id, "align", input.requestKey, digest);
  if (reused) return { revision: reused, reused: true, shifts: [], clippedPixels: 0, unchanged: false };
  const [w, h] = c.payload.logicalSize;
  const stats = c.payload.frames.map((f, i) => frameStats(f.frameId, input.anchorPartId ? layerOf(c, i, input.anchorPartId) : c.composed(i), w, h));
  const shifts = alignmentShifts(stats, c.payload.pivot as Vec, input.mode as AlignMode);
  if (shifts.every(([dx, dy]) => dx === 0 && dy === 0)) return { revision: c.revision, reused: false, shifts, clippedPixels: 0, unchanged: true };
  const extra: PublishFile[] = [];
  let clipped = 0;
  const frames = [];
  for (let fi = 0; fi < c.payload.frames.length; fi++) {
    const f = c.payload.frames[fi]!;
    const [dx, dy] = shifts[fi]!;
    if (dx === 0 && dy === 0) {
      frames.push(f);
      continue;
    }
    const layers = [];
    for (let li = 0; li < f.layers.length; li++) {
      const moved = translate(c.layer(fi, li), w, h, [dx, dy]);
      clipped += moved.clipped;
      const fileKey = `${f.frameId}-${f.layers[li]!.partId}-a${c.revision.number}`.slice(0, 128);
      extra.push({ fileKey, role: "frame", idx: 0, blob: await storeFrame(studio, moved.data, w, h) });
      layers.push({ ...f.layers[li]!, fileId: fileKey, rect: [0, 0, w, h] as [number, number, number, number], offset: [0, 0] as [number, number] });
    }
    frames.push({ ...f, layers, sockets: f.sockets.map((s) => ({ ...s, at: [Math.min(w - 1, Math.max(0, s.at[0] + dx)), Math.min(h - 1, Math.max(0, s.at[1] + dy))] as [number, number] })) });
  }
  const created = publishCandidate(studio, projectId, c, { ...c.payload, frames }, extra, {
    operation: "align",
    mode: input.mode,
    anchorPartId: input.anchorPartId ?? null,
    shifts: c.payload.frames.map((f, i) => ({ frameId: f.frameId, dx: shifts[i]![0], dy: shifts[i]![1] })),
    clippedPixels: clipped,
    warnings: clipped > 0 ? [tx(`${clipped} pixel(s) opacos saíram da célula ao alinhar`, `${clipped} opaque pixel(s) left the cell while aligning`)] : [],
    requestKey: input.requestKey ?? null,
    requestDigest: digest,
  });
  return { revision: created, reused: false, shifts, clippedPixels: clipped, unchanged: false };
}

// ---------------------------------------------------------------------------
// Offline in-betweens
// ---------------------------------------------------------------------------

export const InbetweenInput = z.strictObject({
  clipRevisionId: Id,
  /** Where to add in-betweens; `auto` follows the timing plan's translation suggestions. */
  segments: z.union([z.literal("auto"), z.array(z.strictObject({ afterFrameId: Id, count: z.number().int().min(1).max(3) })).min(1).max(64)]).default("auto"),
  /** `shift` (default) keeps every pixel; `blend` cross-fades (effects); `rife` runs the configured local RIFE command. */
  engine: z.enum(["shift", "blend", "rife"]).default("shift"),
  /** Per-layer engine overrides, e.g. `{ "vfx": "blend" }` to cross-fade only the effect layer. */
  layerEngines: z.record(Slug, z.enum(["shift", "blend", "rife"])).optional(),
  /** Keep the clip length: the earlier key's duration is shared with its in-betweens. */
  preserveTiming: z.boolean().default(true),
  maxStepPx: z.number().int().min(1).max(256).default(12),
  requestKey: RequestKey,
});

export async function inbetweenClip(studio: Studio, projectId: string, raw: z.input<typeof InbetweenInput>) {
  const input = InbetweenInput.parse(raw);
  const c = await loadClipPixels(studio, projectId, input.clipRevisionId);
  const digest = canonicalDigest({ ...input, requestKey: null });
  const reused = reusedRevision(studio, projectId, c.asset.id, "inbetween_local", input.requestKey, digest);
  if (reused) return { revision: reused, reused: true, inserted: [] as string[] };
  const [w, h] = c.payload.logicalSize;
  const frames = c.payload.frames;
  let segments: { afterFrameId: string; count: number }[];
  if (input.segments === "auto") {
    const analysis = analyzeFrames(c.payload, frames.map((_, i) => c.composed(i)));
    segments = timingPlan(c.payload, analysis, { maxStepPx: input.maxStepPx, impactHold: 1 }).suggestions.filter((s) => s.localInbetweens > 0).map((s) => ({ afterFrameId: s.afterFrameId, count: s.localInbetweens }));
    if (segments.length === 0) {
      throw new DomainFailure("validation_failed", tx("Nenhum passo precisa de intermediários por translação; indique os trechos ou use um intermediário gerado (IA) para trocas de pose", "No step needs translation in-betweens; name the segments or use a generated (AI) in-between for pose changes"), { maxStepPx: input.maxStepPx });
    }
  } else {
    segments = input.segments;
  }
  const taken = new Set(frames.map((f) => f.frameId));
  const extra: PublishFile[] = [];
  const out: Payload["frames"] = [];
  const inserted: string[] = [];
  for (let fi = 0; fi < frames.length; fi++) {
    const f = frames[fi]!;
    const seg = segments.find((s) => s.afterFrameId === f.frameId);
    if (!seg) {
      out.push(f);
      continue;
    }
    const ni = fi + 1 < frames.length ? fi + 1 : c.payload.playback === "loop" ? 0 : -1;
    if (ni < 0) throw new DomainFailure("validation_failed", tx(`Não há quadro depois de ${f.frameId} num clipe que não repete`, `There is no frame after ${f.frameId} in a clip that does not loop`), { frameId: f.frameId });
    const next = frames[ni]!;
    const parts = new Set([...f.layers.map((l) => l.partId), ...next.layers.map((l) => l.partId)]);
    let durations: number[];
    try {
      durations = input.preserveTiming ? splitDuration(f.durationMs, seg.count + 1) : Array(seg.count + 1).fill(f.durationMs);
    } catch (err) {
      fail(err);
    }
    out.push({ ...f, durationMs: durations[0]! });
    for (let k = 1; k <= seg.count; k++) {
      const t = k / (seg.count + 1);
      const id = uniqueFrameId(`${f.frameId}.${k}`, taken);
      taken.add(id);
      const layers = [];
      for (const partId of parts) {
        const a = layerOf(c, fi, partId);
        const b = layerOf(c, ni, partId);
        const engine = input.layerEngines?.[partId] ?? input.engine;
        const anchor = (img: Uint8Array) => {
          const s = frameStats(partId, img, w, h);
          return s.foot ?? s.centroid;
        };
        const px = engine === "rife" ? await runInterpolator(a, b, w, h, t) : inbetween(a, b, w, h, anchor(a), anchor(b), t, engine);
        const fileKey = `${id}-${partId}`.slice(0, 128);
        extra.push({ fileKey, role: "frame", idx: 0, blob: await storeFrame(studio, px, w, h) });
        layers.push({ partId, fileId: fileKey, rect: [0, 0, w, h] as [number, number, number, number], offset: [0, 0] as [number, number] });
      }
      // In-betweens carry no sockets or events: markers stay on the authored keys.
      out.push({ frameId: id, durationMs: durations[k]!, layers, sockets: [], rootOffset: f.rootOffset });
      inserted.push(id);
    }
  }
  if (out.length > 256) throw new DomainFailure("validation_failed", tx("Um clipe tem no máximo 256 quadros", "A clip has at most 256 frames"), { frames: out.length });
  const created = publishCandidate(studio, projectId, c, { ...c.payload, frames: out }, extra, {
    operation: "inbetween_local",
    engine: input.engine,
    layerEngines: input.layerEngines ?? null,
    segments,
    inserted,
    preserveTiming: input.preserveTiming,
    warnings: [tx(`${inserted.length} quadro(s) intermediário(s) sintetizado(s) localmente (${input.engine}); revise antes de aprovar`, `${inserted.length} in-between frame(s) synthesised locally (${input.engine}); review before approving`)],
    requestKey: input.requestKey ?? null,
    requestDigest: digest,
  });
  return { revision: created, reused: false, inserted };
}
