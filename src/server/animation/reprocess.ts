import { rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { type ClipPayload, GenerationPlan, Id, type ProcessingMode, SpriteProcessing } from "@/contracts";
import { type TextValue, tx } from "@/i18n/locales";
import { recommendProcessing } from "@/domain/animation/processing";
import { getRevision, publishRevision, recordBlob, type PublishFile, type RevisionView } from "../catalog/catalog";
import type { Db } from "../db/connection";
import { DomainFailure } from "../errors";
import { processSheet, processingOf, sheetOf } from "../jobs/handlers/pipelines/animation";
import { mustBlob, type PipelineEnv } from "../jobs/handlers/pipelines/shared";
import type { Studio } from "../studio";
import { newId } from "../util";
import { loadBase, loadClip } from "./base";

/**
 * Non-destructive reprocessing of a generated clip (no provider call).
 *
 * The provider's sheet is kept as an immutable `raw` file on every clip
 * revision the generation (and its retimes) published. Reprocessing runs the
 * local sheet pipeline again on those exact bytes with another processing mode
 * or manual grid/scale/offsets, and publishes a NEW candidate revision that
 * links the same raw file. Approved revisions, the imported base and the raw
 * sheet are never modified. `preview` computes the result without publishing,
 * so modes can be compared before anything is stored in the catalog.
 */

const MAX_CHAIN = 64;

export const ReprocessInput = z.strictObject({
  clipRevisionId: Id,
  processing: SpriteProcessing,
  /** Compute and return the frames only; nothing is published. */
  preview: z.boolean().default(false),
});
export type ReprocessInput = z.input<typeof ReprocessInput>;

export const RestoreInput = z.strictObject({ clipRevisionId: Id });

interface SheetSource {
  revision: RevisionView;
  payload: ClipPayload;
  assetId: string;
  plan: GenerationPlan;
  generationJobId: string;
  rawSha256: string;
  rawFileId: string;
}

function reportOf(revision: RevisionView): Record<string, unknown> {
  return (revision.technicalReport ?? {}) as Record<string, unknown>;
}

/** Generation job that produced a revision: its attempt, or the job a reprocess recorded. */
function generationJobOf(db: Db, revision: RevisionView): string | null {
  if (revision.jobAttemptId) {
    return db.get<{ job_id: string }>("SELECT job_id FROM job_attempts WHERE id = :id", { id: revision.jobAttemptId })?.job_id ?? null;
  }
  const recorded = reportOf(revision).generationJobId;
  return typeof recorded === "string" ? recorded : null;
}

/** Walks retimes/reprocesses/restores back to the generation, never past MAX_CHAIN revisions. */
function findGeneration(db: Db, projectId: string, start: RevisionView): { jobId: string; revision: RevisionView } | null {
  let current: RevisionView | null = start;
  for (let i = 0; current && i < MAX_CHAIN; i++) {
    const jobId = generationJobOf(db, current);
    if (jobId) return { jobId, revision: current };
    const restored: unknown = reportOf(current).restoredFromRevisionId;
    const next: string | null = typeof restored === "string" ? restored : current.predecessorId;
    current = next ? getRevision(db, projectId, next) : null;
  }
  return null;
}

export function sheetSource(db: Db, projectId: string, clipRevisionId: string): SheetSource {
  const { revision, asset, payload } = loadClip(db, projectId, clipRevisionId);
  const raw = revision.files.find((f) => f.role === "raw");
  if (!raw) {
    throw new DomainFailure(
      "validation_failed",
      tx(
        `${asset.name} r${revision.number} não guarda a imagem bruta do provedor; reprocessar sem nova geração não é possível`,
        `${asset.name} r${revision.number} does not keep the provider's raw image; it cannot be reprocessed without a new generation`,
      ),
      { reason: "raw_missing" },
    );
  }
  if (revision.files.filter((f) => f.role === "raw").length !== 1) {
    throw new DomainFailure("validation_failed", tx("Reprocessar exige exatamente uma folha bruta (rota de folha)", "Reprocessing needs exactly one raw sheet (sheet route)"), { reason: "not_sheet" });
  }
  const generation = findGeneration(db, projectId, revision);
  const row = generation && db.get<{ request_json: string; project_id: string }>("SELECT request_json, project_id FROM jobs WHERE id = :id", { id: generation.jobId });
  if (!generation || !row || row.project_id !== projectId) {
    throw new DomainFailure("not_found", tx("O plano de geração deste clipe não foi encontrado", "The generation plan of this clip was not found"), { reason: "plan_missing" });
  }
  const plan = GenerationPlan.parse((JSON.parse(row.request_json) as { plan: unknown }).plan);
  if (!sheetOf(plan) || !["animate_text", "animate_preset", "animate_skeleton"].includes(plan.operation)) {
    throw new DomainFailure("validation_failed", tx("Só clipes da rota de folha (imagem + referência) podem ser reprocessados", "Only clips from the sheet route (image + reference) can be reprocessed"), { reason: "not_sheet" });
  }
  return { revision, payload, assetId: asset.id, plan, generationJobId: generation.jobId, rawSha256: raw.sha256, rawFileId: raw.fileKey };
}

interface Processed {
  frames: { frameId: string; sha256: string; width: number; height: number; bytes: number }[];
  strip: { sha256: string; width: number; height: number; bytes: number };
  steps: Record<string, unknown>[];
  warnings: TextValue[];
  receivedSize: [number, number] | undefined;
  sheetReport: Record<string, unknown>;
}

async function runSheet(studio: Studio, source: SheetSource, processing: SpriteProcessing): Promise<Processed> {
  const sheet = sheetOf(source.plan)!;
  const unknown = (processing.frameOffsets ?? []).filter((f) => !sheet.frameIds.includes(f.frameId));
  if (unknown.length) throw new DomainFailure("validation_failed", tx(`Quadro desconhecido em frameOffsets: ${unknown[0]!.frameId}`, `Unknown frame in frameOffsets: ${unknown[0]!.frameId}`));
  const dir = path.join(studio.config.paths.staging, "reprocess", newId("rpr"));
  const env: PipelineEnv = { blobs: studio.blobs, config: studio.config, jobId: source.generationJobId, attemptId: "reprocess", signal: AbortSignal.timeout(studio.config.pythonTimeoutMs * 4) };
  try {
    const result = await processSheet(env, source.plan, source.rawSha256, dir, sheet.frameIds, processing);
    const details = result.processed.details as { frames: { frameId: string; sha256: string }[]; sheet: Record<string, unknown> };
    const sizes = new Map((result.extraBlobs ?? []).map((b) => [b.blob.sha256, b]));
    return {
      frames: details.frames.map((f) => {
        const blob = sizes.get(f.sha256)!;
        return { frameId: f.frameId, sha256: f.sha256, width: blob.width, height: blob.height, bytes: blob.blob.bytes };
      }),
      strip: { sha256: result.stored.sha256, width: result.processed.width, height: result.processed.height, bytes: result.stored.bytes },
      steps: result.processed.steps ?? [],
      warnings: result.processed.warnings,
      receivedSize: result.processed.receivedSize,
      sheetReport: details.sheet,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function dataUrl(bytes: Uint8Array): string {
  return `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
}

export async function reprocessClip(studio: Studio, projectId: string, raw: ReprocessInput) {
  const input = ReprocessInput.parse(raw);
  const source = sheetSource(studio.db, projectId, input.clipRevisionId);
  const out = await runSheet(studio, source, input.processing);
  const summary = { processing: input.processing, receivedSize: out.receivedSize, steps: out.steps, warnings: out.warnings, sheet: out.sheetReport };
  if (input.preview) {
    return {
      preview: true as const,
      ...summary,
      strip: dataUrl(await studio.blobs.read(out.strip.sha256)),
      frames: await Promise.all(out.frames.map(async (f) => ({ frameId: f.frameId, src: dataUrl(await studio.blobs.read(f.sha256)) }))),
    };
  }

  const record = (b: { sha256: string; width: number; height: number; bytes: number }) =>
    recordBlob(studio.db, studio.clock, { sha256: b.sha256, bytes: b.bytes, mime: "image/png", modality: "raster", metadata: { width: b.width, height: b.height, producedBy: "reprocess_animation" } });
  const payload = source.payload;
  const byFrame = new Map(out.frames.map((f) => [f.frameId, f]));
  const missing = payload.frames.filter((f) => !byFrame.has(f.frameId));
  if (missing.length) throw new DomainFailure("validation_failed", tx(`A folha não produz o quadro ${missing[0]!.frameId} do clipe`, `The sheet does not produce clip frame ${missing[0]!.frameId}`));
  const previous = reportOf(source.revision);
  const revision = studio.db.transaction(() => {
    out.frames.forEach(record);
    record(out.strip);
    const frameKeys = new Set(payload.frames.map((f) => f.layers[0]!.fileId));
    const files: PublishFile[] = [
      ...payload.frames.map((f, i) => ({ fileKey: f.layers[0]!.fileId, role: "frame", idx: i, blob: mustBlob(studio.db, byFrame.get(f.frameId)!.sha256) })),
      { fileKey: "strip", role: "strip", idx: 0, blob: mustBlob(studio.db, out.strip.sha256) },
      // The provider's sheet and anything else the source linked stays exactly as it was.
      ...source.revision.files.filter((f) => !frameKeys.has(f.fileKey) && f.fileKey !== "strip").map((f) => ({ fileKey: f.fileKey, role: f.role, idx: f.idx, blob: mustBlob(studio.db, f.sha256) })),
    ];
    const baseRevisionId = "baseRevisionId" in source.plan.params ? (source.plan.params.baseRevisionId as string) : null;
    return publishRevision(studio.db, studio.clock, {
      projectId,
      assetId: source.assetId,
      origin: "local_process",
      styleRevisionId: source.revision.styleRevisionId,
      predecessorId: source.revision.id,
      payload,
      files,
      edges: [
        ...(baseRevisionId ? [{ toRevisionId: baseRevisionId, role: "base", ordinal: 0, runtime: false }] : []),
        { toRevisionId: source.revision.id, role: "source", ordinal: 0, runtime: false },
      ],
      technicalReport: {
        operation: "reprocess_animation",
        generated: false,
        providerCalls: 0,
        sourceRevisionId: source.revision.id,
        sourceRevisionNumber: source.revision.number,
        generationJobId: source.generationJobId,
        sourceOperation: source.plan.operation,
        strategy: "reference_sheet",
        routeLabel: previous.routeLabel ?? null,
        baseRevisionId: previous.baseRevisionId ?? baseRevisionId,
        baseAssetId: previous.baseAssetId ?? null,
        frameIds: payload.frames.map((f) => f.frameId),
        durationsMs: payload.frames.map((f) => f.durationMs),
        rawFileKey: source.rawFileId,
        rawSha256: source.rawSha256,
        processing: input.processing,
        receivedImages: 1,
        frames: [{ receivedSize: out.receivedSize, steps: out.steps, details: { kind: "sheet", sheet: out.sheetReport, processing: input.processing } }],
        warnings: out.warnings,
      },
    });
  });
  return { preview: false as const, ...summary, revision };
}

/** Publishes an earlier revision's payload and files again as the newest candidate; nothing else changes. */
export function restoreClipRevision(studio: Studio, projectId: string, raw: z.input<typeof RestoreInput>) {
  const input = RestoreInput.parse(raw);
  const { revision, asset, payload } = loadClip(studio.db, projectId, input.clipRevisionId);
  const latest = studio.db.get<{ id: string }>("SELECT id FROM asset_revisions WHERE asset_id = :a ORDER BY number DESC LIMIT 1", { a: asset.id })!;
  if (latest.id === revision.id) return { revision, unchanged: true };
  const created = publishRevision(studio.db, studio.clock, {
    projectId,
    assetId: asset.id,
    origin: "edit",
    styleRevisionId: revision.styleRevisionId,
    predecessorId: latest.id,
    payload,
    files: revision.files.map((f) => ({ fileKey: f.fileKey, role: f.role, idx: f.idx, blob: mustBlob(studio.db, f.sha256) })),
    edges: [{ toRevisionId: revision.id, role: "source", ordinal: 0, runtime: false }],
    technicalReport: {
      ...reportOf(revision),
      operation: "restore",
      generated: false,
      providerCalls: 0,
      restoredFromRevisionId: revision.id,
      restoredFromNumber: revision.number,
    },
  });
  return { revision: created, unchanged: false };
}

// ---------------------------------------------------------------------------
// Inspection and recommendation
// ---------------------------------------------------------------------------

interface StepReport {
  operation?: string;
  skipped?: boolean;
  detected?: boolean;
  forced?: boolean;
  cell?: [number, number];
  grid?: [number, number];
  agreement?: number;
  agreementOver?: string;
}

/** Everything the comparison workspace needs about one clip revision, without touching pixels. */
export function inspectClip(studio: Studio, projectId: string, clipRevisionId: string) {
  const { revision, asset, payload } = loadClip(studio.db, projectId, clipRevisionId);
  const report = reportOf(revision);
  let reprocessable: { ok: true } | { ok: false; reason: TextValue };
  let plan: GenerationPlan | null = null;
  try {
    plan = sheetSource(studio.db, projectId, clipRevisionId).plan;
    reprocessable = { ok: true };
  } catch (err) {
    if (!(err instanceof DomainFailure)) throw err;
    reprocessable = { ok: false, reason: err.messages ?? err.message };
  }
  const baseRevisionId = (report.baseRevisionId as string | undefined) ?? (plan && "baseRevisionId" in plan.params ? (plan.params.baseRevisionId as string) : undefined);
  const base = baseRevisionId ? loadBase(studio.db, projectId, baseRevisionId, { approved: false }) : null;
  const view = base?.payload.views.find((v) => v.direction === payload.direction) ?? base?.payload.views[0];
  const frameReport = (report.frames as { receivedSize?: [number, number]; steps?: StepReport[]; details?: { sheet?: Record<string, unknown> } }[] | undefined)?.[0];
  const unzoom = frameReport?.steps?.find((s) => s.operation === "unzoom");
  const fileId = (key: string | undefined) => (key ? revision.files.find((f) => f.fileKey === key)?.id ?? null : null);
  const history: { revisionId: string; number: number; status: string; operation: string; mode: ProcessingMode | null; createdAt: string }[] = [];
  for (let current: RevisionView | null = revision, i = 0; current && i < MAX_CHAIN; i++) {
    const r = reportOf(current);
    history.push({
      revisionId: current.id,
      number: current.number,
      status: current.status,
      operation: typeof r.operation === "string" ? r.operation : current.origin,
      mode: (r.processing as { mode?: ProcessingMode } | undefined)?.mode ?? (current.origin === "generation" ? processingModeOf(studio.db, current) : null),
      createdAt: current.createdAt,
    });
    current = current.predecessorId ? getRevision(studio.db, projectId, current.predecessorId) : null;
  }
  return {
    revisionId: revision.id,
    assetId: asset.id,
    cell: payload.logicalSize,
    pivot: payload.pivot,
    groundY: payload.pivot[1],
    direction: payload.direction,
    playback: payload.playback,
    frames: payload.frames.map((f) => ({ frameId: f.frameId, durationMs: f.durationMs, fileId: fileId(f.layers[0]?.fileId) })),
    reference: base && view ? { revisionId: base.revision.id, assetName: base.asset.name, fileId: base.revision.files.find((f) => f.fileKey === view.fileId)?.id ?? null, size: base.payload.logicalSize, groundOrigin: base.payload.groundOrigin } : null,
    raw: { fileId: revision.files.find((f) => f.role === "raw")?.id ?? null, size: frameReport?.receivedSize ?? null },
    strip: { fileId: fileId("strip") },
    grid: unzoom
      ? { skipped: Boolean(unzoom.skipped), detected: Boolean(unzoom.detected), forced: Boolean(unzoom.forced), cellPx: unzoom.cell?.[0] ?? null, grid: unzoom.grid ?? null, agreement: unzoom.agreement ?? null, agreementOver: unzoom.agreementOver ?? null }
      : null,
    sheet: frameReport?.details?.sheet ?? null,
    processing: (report.processing as SpriteProcessing | undefined) ?? (plan ? processingOf(plan) : null),
    warnings: (report.warnings as TextValue[] | undefined) ?? [],
    steps: frameReport?.steps ?? [],
    history,
    reprocessable,
    recommendation: base ? recommendProcessing({ payload: base.payload, technicalReport: base.revision.technicalReport }) : null,
  };
}

function processingModeOf(db: Db, revision: RevisionView): ProcessingMode | null {
  const jobId = generationJobOf(db, revision);
  const row = jobId ? db.get<{ request_json: string }>("SELECT request_json FROM jobs WHERE id = :id", { id: jobId }) : undefined;
  if (!row) return null;
  const parsed = GenerationPlan.safeParse((JSON.parse(row.request_json) as { plan: unknown }).plan);
  return parsed.success && sheetOf(parsed.data) ? processingOf(parsed.data).mode : null;
}
