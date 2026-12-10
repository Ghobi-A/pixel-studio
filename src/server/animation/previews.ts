import { z } from "zod";
import { Id } from "@/contracts/common";
import { analyzeFrames, frameDifference } from "@/domain/animation/frame-ops";
import { frameAt } from "@/domain/animation/timeline";
import { encodeGif } from "@/lib/media/gif";
import { tx } from "@/i18n/locales";
import { DomainFailure } from "../errors";
import { decodePng, encodePngDeflate } from "../equipment/png";
import type { Studio } from "../studio";
import { loadBase } from "./base";
import { loadClipPixels } from "./frame-tools";

/**
 * Display previews of clip revisions as real image bytes (PNG / GIF) for
 * agents and other clients: a sprite sheet, one frame, an animated GIF and a
 * side-by-side comparison. Previews may be enlarged by an integer factor with
 * nearest neighbour; the stored artwork is never changed.
 */

export interface Preview {
  mime: "image/png" | "image/gif";
  bytes: Uint8Array;
  width: number;
  height: number;
}

type Rgba = { width: number; height: number; data: Uint8Array };

function blank(width: number, height: number, background: "transparent" | "checker"): Rgba {
  const data = new Uint8Array(width * height * 4);
  if (background === "checker") {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const v = ((x >> 3) + (y >> 3)) % 2 ? 0x3a : 0x2a;
      data.set([v, v, v + 4, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/** Source-over of `src` (cell) into `dst` at (ox, oy), scaled by an integer `k`. */
function paste(dst: Rgba, src: Uint8Array, sw: number, sh: number, ox: number, oy: number, k: number) {
  for (let y = 0; y < sh * k; y++) {
    for (let x = 0; x < sw * k; x++) {
      const s = ((Math.floor(y / k)) * sw + Math.floor(x / k)) * 4;
      const a = src[s + 3]! / 255;
      if (a === 0) continue;
      const d = ((oy + y) * dst.width + ox + x) * 4;
      const b = dst.data[d + 3]! / 255;
      const o = a + b * (1 - a);
      for (let c = 0; c < 3; c++) dst.data[d + c] = Math.round((src[s + c]! * a + dst.data[d + c]! * b * (1 - a)) / o);
      dst.data[d + 3] = Math.round(o * 255);
    }
  }
}

const png = (img: Rgba): Preview => ({ mime: "image/png", bytes: encodePngDeflate(img), width: img.width, height: img.height });
/** Keeps previews well under typical MCP image limits. */
const MAX_SIDE = 4096;
function fitScale(w: number, h: number, scale: number): number {
  return Math.max(1, Math.min(scale, Math.floor(MAX_SIDE / Math.max(w, h)) || 1));
}

export const PreviewInput = z.strictObject({
  clipRevisionId: Id,
  kind: z.enum(["sheet", "frame", "gif"]).default("sheet"),
  frameId: Id.optional(),
  scale: z.number().int().min(1).max(8).default(1),
  background: z.enum(["transparent", "checker"]).default("transparent"),
  /** Sheet only: frames per row (default all in one row, wrapping past 8). */
  columns: z.number().int().min(1).max(64).optional(),
});

export async function clipPreview(studio: Studio, projectId: string, raw: z.input<typeof PreviewInput>): Promise<Preview> {
  const input = PreviewInput.parse(raw);
  const c = await loadClipPixels(studio, projectId, input.clipRevisionId);
  const [w, h] = c.payload.logicalSize;
  const n = c.payload.frames.length;
  if (input.kind === "frame") {
    const i = input.frameId ? c.payload.frames.findIndex((f) => f.frameId === input.frameId) : 0;
    if (i < 0) throw new DomainFailure("not_found", tx(`O quadro ${input.frameId} não existe`, `Frame ${input.frameId} does not exist`));
    const k = fitScale(w, h, input.scale);
    const img = blank(w * k, h * k, input.background);
    paste(img, c.composed(i), w, h, 0, 0, k);
    return png(img);
  }
  if (input.kind === "gif") {
    const k = fitScale(w, h, Math.min(input.scale, 4));
    const frames = c.payload.frames.map((f, i) => {
      const img = blank(w * k, h * k, input.background);
      paste(img, c.composed(i), w, h, 0, 0, k);
      return { rgba: img.data, durationMs: f.durationMs };
    });
    const bytes = encodeGif(w * k, h * k, frames, c.payload.playback !== "once");
    return { mime: "image/gif", bytes, width: w * k, height: h * k };
  }
  const columns = Math.min(n, input.columns ?? (n <= 8 ? n : 8));
  const rows = Math.ceil(n / columns);
  const k = fitScale(w * columns, h * rows, input.scale);
  const img = blank(w * columns * k, h * rows * k, input.background);
  for (let i = 0; i < n; i++) paste(img, c.composed(i), w, h, (i % columns) * w * k, Math.floor(i / columns) * h * k, k);
  return png(img);
}

export const CompareInput = z.strictObject({
  clipRevisionId: Id,
  otherRevisionId: Id,
  /** Number of evenly spaced time samples shown and measured. */
  samples: z.number().int().min(2).max(32).default(8),
  scale: z.number().int().min(1).max(4).default(1),
});

/**
 * Compares two clip revisions on a shared timeline: both are sampled at the
 * same instants (so different frame counts and timings line up), with a
 * difference score per sample, timing and loop/alignment reports for each, and
 * a two-row contact sheet (top: `clipRevisionId`, bottom: `otherRevisionId`).
 */
export async function compareClips(studio: Studio, projectId: string, raw: z.input<typeof CompareInput>) {
  const input = CompareInput.parse(raw);
  const a = await loadClipPixels(studio, projectId, input.clipRevisionId);
  const b = await loadClipPixels(studio, projectId, input.otherRevisionId);
  const [w, h] = a.payload.logicalSize;
  if (b.payload.logicalSize[0] !== w || b.payload.logicalSize[1] !== h) {
    throw new DomainFailure("validation_failed", tx("Os clipes têm tamanhos de célula diferentes", "The clips have different cell sizes"), { a: a.payload.logicalSize, b: b.payload.logicalSize });
  }
  const da = a.payload.frames.map((f) => f.durationMs);
  const db = b.payload.frames.map((f) => f.durationMs);
  const total = Math.max(da.reduce((x, y) => x + y, 0), db.reduce((x, y) => x + y, 0));
  const cache = new Map<string, Uint8Array>();
  const frame = (c: typeof a, i: number) => {
    const key = `${c.revision.id}:${i}`;
    if (!cache.has(key)) cache.set(key, c.composed(i));
    return cache.get(key)!;
  };
  const samples = Array.from({ length: input.samples }, (_, s) => {
    const t = Math.floor((s * total) / input.samples);
    const ia = frameAt(da, t, "once");
    const ib = frameAt(db, t, "once");
    return { timeMs: t, frameA: a.payload.frames[ia]!.frameId, frameB: b.payload.frames[ib]!.frameId, ia, ib, difference: Math.round(frameDifference(frame(a, ia), frame(b, ib)) * 100) / 100 };
  });
  const k = fitScale(w * input.samples, h * 2, input.scale);
  const img = blank(w * input.samples * k, h * 2 * k, "checker");
  samples.forEach((s, i) => {
    paste(img, frame(a, s.ia), w, h, i * w * k, 0, k);
    paste(img, frame(b, s.ib), w, h, i * w * k, h * k, k);
  });
  const summary = (c: typeof a) => {
    const analysis = analyzeFrames(c.payload, c.payload.frames.map((_, i) => frame(c, i)));
    const durations = c.payload.frames.map((f) => f.durationMs);
    const steps = analysis.transitions.map((t) => t.difference);
    return {
      revisionId: c.revision.id,
      number: c.revision.number,
      status: c.revision.status,
      frames: durations.length,
      totalMs: durations.reduce((x, y) => x + y, 0),
      playback: c.payload.playback,
      events: c.payload.events.length,
      layers: [...new Set(c.payload.frames.flatMap((f) => f.layers.map((l) => l.partId)))],
      /** Largest single-step change: lower means a smoother sequence. */
      maxStepDifference: steps.length ? Math.max(...steps) : 0,
      meanStepDifference: steps.length ? Math.round((steps.reduce((x, y) => x + y, 0) / steps.length) * 100) / 100 : 0,
      loop: analysis.loop,
      alignment: analysis.alignment,
    };
  };
  return {
    a: summary(a),
    b: summary(b),
    samples: samples.map(({ timeMs, frameA, frameB, difference }) => ({ timeMs, frameA, frameB, difference })),
    image: png(img),
  };
}

/** The approved base view image (the authoritative character reference) for a direction. */
export async function characterReference(studio: Studio, projectId: string, baseRevisionId: string, direction?: string): Promise<Preview & { direction: string }> {
  const base = loadBase(studio.db, projectId, baseRevisionId, { approved: false });
  const view = base.payload.views.find((v) => v.direction === direction) ?? base.payload.views[0];
  if (!view) throw new DomainFailure("not_found", tx("A base não tem vistas", "The base has no views"));
  const file = base.revision.files.find((f) => f.fileKey === view.fileId);
  if (!file) throw new DomainFailure("not_found", tx("Arquivo da vista ausente", "View file is missing"));
  const img = decodePng(await studio.blobs.read(file.sha256));
  return { ...png(img), direction: view.direction };
}
