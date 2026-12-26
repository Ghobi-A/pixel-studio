import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z, ZodError } from "zod";
import type { BasePayload, ClipPayload } from "@/contracts";
import { Id } from "@/contracts/common";
import { tx } from "@/i18n/locales";
import { readZip } from "@/lib/zip";
import { AlignInput, alignClip, analyzeClip, AnalyzeInput, EditFramesInput, editClipFrames, inbetweenClip, InbetweenInput } from "@/server/animation/frame-tools";
import { characterReference, clipPreview, CompareInput, compareClips, PreviewInput, type Preview } from "@/server/animation/previews";
import { inspectClip, reprocessClip, restoreClipRevision } from "@/server/animation/reprocess";
import { buildAnimationPlan, RetimeInput, retimeClipRevision, RunAnimationInput, runAnimationChecked } from "@/server/animation/service";
import { getAsset, getProject, getRevision, listAssets, listProjects, listRevisions, reviewRevision, type RevisionView } from "@/server/catalog/catalog";
import { DomainFailure } from "@/server/errors";
import { exportFilePath, getExport, requestExport } from "@/server/export/exports";
import { ExportProfileId } from "@/server/export/profiles";
import { health, jobView } from "@/server/services";
import type { Studio } from "@/server/studio";

/**
 * Pixel Studio as an MCP server. Every tool is a thin adapter over the same
 * services, Zod contracts, catalog and job queue the web app uses — no second
 * database and no second pipeline. Conventions:
 *
 * - Results carry JSON text plus `structuredContent`; images come back as MCP
 *   image content (PNG/GIF bytes), never as local paths.
 * - Failures are tool errors with `{ error: { code, message, details } }`
 *   using the app's stable error codes.
 * - Spending (generation) and state-changing review/export steps require
 *   `confirm: true`; without it the tool explains what would happen and does
 *   nothing.
 * - Generation is asynchronous: submit returns a job; poll `get_job`. The
 *   worker (`npm run worker`) must be running for jobs to progress.
 * - Idempotency: generation reuses the plan-digest key (same plan → same
 *   job); local edits accept `requestKey` (same key + same request → same
 *   revision; different request → `idempotency_conflict`).
 */

export const MCP_SERVER_NAME = "pixel-studio";

type Content = CallToolResult["content"][number];

function errorResult(err: unknown): CallToolResult {
  let error: { code: string; message: string; details?: unknown };
  if (err instanceof DomainFailure) error = { code: err.code, message: err.messages?.en ?? err.message, ...(err.details ? { details: err.details } : {}) };
  else if (err instanceof ZodError) error = { code: "validation_failed", message: "Invalid input", details: { issues: err.issues.slice(0, 20) } };
  else error = { code: "internal", message: err instanceof Error ? err.message : String(err) };
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }], structuredContent: { error } };
}

function ok(data: Record<string, unknown>, extra: Content[] = []): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }, ...extra], structuredContent: data };
}

function image(p: Preview): Content {
  return { type: "image", data: Buffer.from(p.bytes).toString("base64"), mimeType: p.mime };
}

function needConfirmation(action: string, wouldDo: Record<string, unknown>): never {
  throw new DomainFailure("validation_failed", tx(`Confirmação explícita necessária: chame de novo com confirm: true para ${action}`, `Explicit confirmation required: call again with confirm: true to ${action}`), { confirmationRequired: true, ...wouldDo });
}

const mediaUri = (projectId: string, fileId: string) => `pixel-studio://projects/${projectId}/media/${fileId}`;

function revisionSummary(projectId: string, r: RevisionView) {
  const report = (r.technicalReport ?? {}) as { operation?: string; warnings?: unknown[]; sourceRevisionId?: string };
  const clip = r.payload as Partial<ClipPayload>;
  return {
    revisionId: r.id,
    assetId: r.assetId,
    number: r.number,
    status: r.status,
    origin: r.origin,
    createdAt: r.createdAt,
    operation: report.operation ?? null,
    sourceRevisionId: report.sourceRevisionId ?? r.predecessorId,
    warnings: report.warnings?.length ?? 0,
    ...(clip.frames ? { frames: clip.frames.length, totalMs: clip.frames.reduce((a, f) => a + f.durationMs, 0), playback: clip.playback, logicalSize: clip.logicalSize, direction: clip.direction } : {}),
    files: r.files.map((f) => ({ fileKey: f.fileKey, role: f.role, mime: f.mime, uri: mediaUri(projectId, f.id) })),
  };
}

const exportRoot = () => path.resolve(process.env.PIXEL_STUDIO_MCP_EXPORT_ROOT ?? path.join(os.tmpdir(), "pixel-studio-exports"));

export function createMcpServer(studio: Studio, wakeWorker?: () => Promise<void>): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: "0.1.0" },
    {
      instructions:
        "Pixel Studio: local pixel-art animation production. Discover with list_projects → list_characters → list_animations; inspect with inspect_animation and preview_animation. Local tools (edit/align/inbetween/retime/reprocess) never call a provider and always publish a new CANDIDATE revision. Generation spends provider quota: preview_generation first, then submit_generation with confirm: true. Approval and export need confirm: true.",
    },
  );

  const tool = <S extends z.ZodObject>(name: string, config: { title: string; description: string; input: S; readOnly?: boolean; destructive?: boolean; openWorld?: boolean }, run: (args: z.output<S>) => Promise<CallToolResult>) => {
    server.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema: config.input,
        annotations: { readOnlyHint: config.readOnly ?? false, destructiveHint: config.destructive ?? false, idempotentHint: config.readOnly ?? false, openWorldHint: config.openWorld ?? false },
      },
      (async (args: unknown) => {
        try {
          return await run(config.input.parse(args) as z.output<S>);
        } catch (err) {
          return errorResult(err);
        }
      }) as never,
    );
  };

  const P = { projectId: Id };

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------

  tool("studio_health", { title: "Studio health", description: "Database schema, Python processor, worker and provider readiness. Jobs only progress while a worker is online.", input: z.strictObject({}), readOnly: true }, async () => ok((await health(studio)) as Record<string, unknown>));

  tool("list_projects", { title: "List projects", description: "Projects in this studio.", input: z.strictObject({}), readOnly: true }, async () =>
    ok({ projects: listProjects(studio.db).map((p) => ({ projectId: p.id, name: p.name })) }),
  );

  tool(
    "list_characters",
    { title: "List characters", description: "Character bases (the authoritative references) in a project, optionally filtered by name. Includes approved revision, views and clip count.", input: z.strictObject({ ...P, query: z.string().max(120).optional() }), readOnly: true },
    async ({ projectId, query }) => {
      getProject(studio.db, projectId);
      const assets = listAssets(studio.db, projectId, { family: "character" });
      const q = query?.trim().toLowerCase();
      const characters = assets
        .filter((a) => a.kind === "base" && (!q || a.name.toLowerCase().includes(q)))
        .map((a) => {
          const approved = a.approvedRevisionId ? getRevision(studio.db, projectId, a.approvedRevisionId) : null;
          const base = approved?.payload as BasePayload | undefined;
          return {
            assetId: a.id,
            name: a.name,
            approvedRevisionId: a.approvedRevisionId,
            logicalSize: base?.logicalSize ?? null,
            views: base?.views.map((v) => v.direction) ?? [],
            clips: assets.filter((c) => c.kind === "clip" && c.name.startsWith(`${a.name} · `)).length,
          };
        });
      return ok({ characters });
    },
  );

  tool(
    "list_animations",
    { title: "List animations", description: "Animation clips (optionally for one character) with every revision: status, frames, timing and media URIs.", input: z.strictObject({ ...P, character: z.string().max(120).optional() }), readOnly: true },
    async ({ projectId, character }) => {
      getProject(studio.db, projectId);
      const prefix = character?.trim().toLowerCase();
      const clips = listAssets(studio.db, projectId, { family: "character" })
        .filter((a) => a.kind === "clip" && (!prefix || a.name.toLowerCase().startsWith(`${prefix} · `)))
        .map((a) => ({ assetId: a.id, name: a.name, activeRevisionId: a.approvedRevisionId, revisions: listRevisions(studio.db, projectId, a.id).map((r) => revisionSummary(projectId, r)) }));
      return ok({ clips });
    },
  );

  tool(
    "get_character_reference",
    { title: "Get character reference", description: "The authoritative character reference image (an approved base view) for a direction, as image content.", input: z.strictObject({ ...P, baseRevisionId: Id, direction: z.string().max(4).optional() }), readOnly: true },
    async ({ projectId, baseRevisionId, direction }) => {
      const ref = await characterReference(studio, projectId, baseRevisionId, direction);
      return ok({ baseRevisionId, direction: ref.direction, width: ref.width, height: ref.height }, [image(ref)]);
    },
  );

  // -------------------------------------------------------------------------
  // Inspection, planning, previews and comparison
  // -------------------------------------------------------------------------

  tool(
    "inspect_animation",
    {
      title: "Inspect animation",
      description: "Everything about one clip revision: frames and durations, events, layers, reference, raw sheet, processing report, warnings, history, plus pixel analysis (bounds, ground contact, step differences, loop seam, alignment).",
      input: z.strictObject({ ...P, clipRevisionId: Id }),
      readOnly: true,
    },
    async ({ projectId, clipRevisionId }) => {
      const inspection = inspectClip(studio, projectId, clipRevisionId);
      const { analysis, layers } = await analyzeClip(studio, projectId, { clipRevisionId });
      const revision = getRevision(studio.db, projectId, clipRevisionId);
      const clip = revision.payload as ClipPayload;
      return ok({
        revision: revisionSummary(projectId, revision),
        events: clip.events,
        layers,
        frames: clip.frames.map((f) => ({ frameId: f.frameId, durationMs: f.durationMs, layers: f.layers.map((l) => l.partId), sockets: f.sockets.length })),
        inspection: { ...inspection, steps: undefined },
        analysis,
      });
    },
  );

  tool(
    "plan_animation_timing",
    {
      title: "Plan motion and timing",
      description: "A motion and timing plan for a clip: where translation in-betweens help (offline), where the pose changes too much for anything but an AI in-between, and an impact hold that keeps the total length. Read-only; apply with inbetween_animation / retime_animation / preview_generation.",
      input: AnalyzeInput.extend(P),
      readOnly: true,
    },
    async ({ projectId, ...rest }) => ok((await analyzeClip(studio, projectId, rest)) as unknown as Record<string, unknown>),
  );

  tool(
    "preview_animation",
    { title: "Preview animation", description: "Image content for a clip revision: the sprite sheet, one frame, or an animated GIF. `scale` enlarges with nearest neighbour for viewing only.", input: PreviewInput.extend(P), readOnly: true },
    async ({ projectId, ...rest }) => {
      const p = await clipPreview(studio, projectId, rest);
      return ok({ clipRevisionId: rest.clipRevisionId, kind: rest.kind, mimeType: p.mime, width: p.width, height: p.height }, [image(p)]);
    },
  );

  tool(
    "compare_revisions",
    { title: "Compare revisions", description: "Compares two clip revisions on a shared timeline (different frame counts line up by time): per-sample difference, step smoothness, loop and alignment for each, and a two-row image (top: clipRevisionId, bottom: otherRevisionId).", input: CompareInput.extend(P), readOnly: true },
    async ({ projectId, ...rest }) => {
      const { image: img, ...data } = await compareClips(studio, projectId, rest);
      return ok(data as Record<string, unknown>, [image(img)]);
    },
  );

  // -------------------------------------------------------------------------
  // Generation (spends provider quota)
  // -------------------------------------------------------------------------

  tool(
    "preview_generation",
    {
      title: "Preview a generation plan",
      description: "Builds the frozen generation plan without submitting: route, cost estimate, pinned inputs and the plan digest to pass to submit_generation. Operations include animate_text, animate_preset, interpolate_frames (AI in-betweens between two keyframes) and correct_frame (regenerate one frame with its neighbours and the character reference).",
      input: z.strictObject({ ...P, plan: RunAnimationInput.shape.plan }),
      readOnly: true,
    },
    async ({ projectId, plan }) => {
      const planned = buildAnimationPlan(studio, projectId, plan);
      return ok({ planDigest: planned.digest, route: planned.route, summary: planned.summary, costCheck: planned.costCheck, estimate: planned.plan.limits.estimate, destination: planned.destination, plan: planned.plan });
    },
  );

  tool(
    "submit_generation",
    {
      title: "Submit a generation",
      description: "Queues a generation job for a plan previewed with preview_generation. Spends provider quota: requires confirm: true and the unchanged planDigest. Idempotent: the same plan (and variation) returns the same job. Poll get_job; the result is a candidate revision.",
      input: z.strictObject({ ...P, plan: RunAnimationInput.shape.plan, planDigest: z.string().length(64), variation: z.number().int().min(0).max(999).default(0), allowUnknownCost: z.boolean().default(false), confirm: z.literal(true).optional() }),
      openWorld: true,
    },
    async ({ projectId, plan, planDigest, variation, allowUnknownCost, confirm }) => {
      const planned = buildAnimationPlan(studio, projectId, plan);
      if (planned.digest !== planDigest) {
        throw new DomainFailure("idempotency_conflict", tx("O plano mudou desde a prévia; gere a prévia de novo", "The plan changed since the preview; preview it again"), { expected: planDigest, actual: planned.digest });
      }
      if (planned.costCheck.kind === "unknown" && !allowUnknownCost) {
        throw new DomainFailure("budget_exceeded", tx("Custo desconhecido nesta rota: passe allowUnknownCost: true para aceitar", "Unknown cost on this route: pass allowUnknownCost: true to accept it"), { estimate: planned.plan.limits.estimate });
      }
      if (!confirm) needConfirmation("spend provider quota on this generation", { estimate: planned.plan.limits.estimate, destination: planned.destination, route: planned.route });
      const res = await runAnimationChecked(studio, projectId, { plan, variation, allowUnknownCost });
      if (res.job.state === "queued" || res.job.state === "running") await wakeWorker?.();
      return ok({ job: { jobId: res.job.id, state: res.job.state }, created: res.created, targetAssetId: res.targetAssetId, idempotencyKey: res.idempotencyKey, planDigest: res.digest });
    },
  );

  tool("get_job", { title: "Get job", description: "State, stage, parts, cost and result of a job (generation or export). A finished generation lists the candidate revisions it published.", input: z.strictObject({ ...P, jobId: Id }), readOnly: true }, async ({ projectId, jobId }) => {
    const view = jobView(studio, studio.queue.getForProject(projectId, jobId));
    return ok({ job: { ...view, request: undefined } });
  });

  tool("list_jobs", { title: "List jobs", description: "Recent jobs of a project, newest first.", input: z.strictObject({ ...P, active: z.boolean().default(false), limit: z.number().int().min(1).max(100).default(20) }), readOnly: true }, async ({ projectId, active, limit }) =>
    ok({ jobs: studio.queue.list(projectId, { active, limit }).map((j) => ({ jobId: j.id, kind: j.kind, state: j.state, stage: j.stage, createdAt: j.created_at, finishedAt: j.finished_at })) }),
  );

  tool("cancel_job", { title: "Cancel job", description: "Requests cancellation of a queued or running job. Requires confirm: true.", input: z.strictObject({ ...P, jobId: Id, confirm: z.literal(true).optional() }), destructive: true }, async ({ projectId, jobId, confirm }) => {
    if (!confirm) needConfirmation("cancel this job", { jobId });
    const job = studio.queue.requestCancel(projectId, jobId);
    return ok({ jobId: job.id, state: job.state, cancelRequested: job.cancel_requested_at !== null });
  });

  // -------------------------------------------------------------------------
  // Local, non-destructive processing (no provider call; new candidates)
  // -------------------------------------------------------------------------

  const published = (projectId: string, r: { revision: RevisionView; reused?: boolean; unchanged?: boolean }, extra: Record<string, unknown> = {}) =>
    ok({ revision: revisionSummary(projectId, r.revision), reused: r.reused ?? false, unchanged: r.unchanged ?? false, ...extra });

  tool(
    "edit_animation_frames",
    { title: "Edit frames", description: "Duplicate, delete, move or re-time individual frames and publish a new candidate. Event markers stay on their frames; deleting a frame with events needs moveEventsTo.", input: EditFramesInput.extend(P) },
    async ({ projectId, ...rest }) => published(projectId, await editClipFrames(studio, projectId, rest)),
  );

  tool(
    "retime_animation",
    { title: "Retime animation", description: "New per-frame durations (and optionally playback) with the same pixels, as a new candidate. Use plan_animation_timing's proposedDurationsMs for an impact hold that keeps the length.", input: RetimeInput.extend(P) },
    async ({ projectId, ...rest }) => published(projectId, retimeClipRevision(studio, projectId, rest)),
  );

  tool(
    "align_animation",
    { title: "Align to pivot", description: "Shifts frames by whole pixels so the ground contact sits on the clip pivot (ground = vertical, foot = horizontal, both). anchorPartId measures one layer (e.g. the character, not the VFX); all layers move together.", input: AlignInput.extend(P) },
    async ({ projectId, ...rest }) => {
      const r = await alignClip(studio, projectId, rest);
      return published(projectId, r, { shifts: r.shifts, clippedPixels: r.clippedPixels });
    },
  );

  tool(
    "inbetween_animation",
    {
      title: "Add in-betweens (offline)",
      description: "Synthesises in-between frames locally and publishes a candidate. Engines: shift (default; exact pixels moved along the motion — smooths travel, keeps identity), blend (cross-fade; for VFX layers via layerEngines), rife (local RIFE command if configured). Timing is preserved by splitting the earlier key's duration. For new POSES use preview_generation with interpolate_frames.",
      input: InbetweenInput.extend(P),
    },
    async ({ projectId, ...rest }) => {
      const r = await inbetweenClip(studio, projectId, rest);
      return published(projectId, r, { inserted: r.inserted });
    },
  );

  tool(
    "reprocess_animation",
    { title: "Reprocess from raw", description: "Re-runs local processing on the kept raw provider sheet (native_detail / strict_pixel_art / automatic). preview: true returns frames without publishing; otherwise a new candidate.", input: z.strictObject({ ...P, clipRevisionId: Id, processing: z.record(z.string(), z.unknown()), preview: z.boolean().default(true) }) },
    async ({ projectId, clipRevisionId, processing, preview }) => {
      const res = await reprocessClip(studio, projectId, { clipRevisionId, processing: processing as never, preview });
      if (res.preview) return ok({ preview: true, processing: res.processing, warnings: res.warnings, sheet: res.sheet, frames: res.frames.map((f) => f.frameId) });
      return published(projectId, { revision: res.revision });
    },
  );

  tool(
    "restore_revision",
    { title: "Restore revision", description: "Republishes an earlier clip revision as a new candidate (history is kept).", input: z.strictObject({ ...P, clipRevisionId: Id }) },
    async ({ projectId, clipRevisionId }) => published(projectId, restoreClipRevision(studio, projectId, { clipRevisionId })),
  );

  // -------------------------------------------------------------------------
  // Review and export (explicit confirmation)
  // -------------------------------------------------------------------------

  tool(
    "review_revision",
    { title: "Approve or reject", description: "Approves a candidate (it becomes the active revision; the previous one stays in history) or rejects it. Requires confirm: true. Fails with revision_conflict if the active revision changed.", input: z.strictObject({ ...P, revisionId: Id, decision: z.enum(["approve", "reject"]), reason: z.string().trim().max(500).optional(), confirm: z.literal(true).optional() }), destructive: true },
    async ({ projectId, revisionId, decision, reason, confirm }) => {
      const revision = getRevision(studio.db, projectId, revisionId);
      const asset = getAsset(studio.db, projectId, revision.assetId);
      if (decision === "reject" && !reason) throw new DomainFailure("validation_failed", tx("Rejeição exige um motivo", "Rejecting needs a reason"));
      if (!confirm) needConfirmation(`${decision} ${asset.name} r${revision.number}`, { revisionId, currentActiveRevisionId: asset.approvedRevisionId, decision });
      const res = reviewRevision(studio.db, studio.clock, { projectId, assetId: asset.id, revisionId, decision, reason: reason ?? "Approved through MCP", expectedActiveRevisionId: asset.approvedRevisionId });
      return ok({ result: res as unknown as Record<string, unknown> });
    },
  );

  tool(
    "export_package",
    { title: "Export package", description: "Queues a validated export of approved revisions and their runtime dependencies (godot-v1 for a Godot 4.3+ project; portable-v1 manifest always included). Requires confirm: true. Poll get_export.", input: z.strictObject({ ...P, revisionIds: z.array(Id).min(1).max(500), profile: ExportProfileId.default("godot-v1"), idempotencyKey: z.string().min(8).max(200).optional(), confirm: z.literal(true).optional() }), destructive: false },
    async ({ projectId, revisionIds, profile, idempotencyKey, confirm }) => {
      if (!confirm) needConfirmation(`export ${revisionIds.length} revision(s) as ${profile}`, { revisionIds, profile });
      const res = requestExport(studio, projectId, { revisionIds, profile }, idempotencyKey);
      if (res.export.state === "pending") await wakeWorker?.();
      return ok({ export: res.export as unknown as Record<string, unknown>, created: res.created });
    },
  );

  tool("get_export", { title: "Get export", description: "State of an export; when ready, its file name and size.", input: z.strictObject({ ...P, exportId: Id }), readOnly: true }, async ({ projectId, exportId }) => ok({ export: getExport(studio.db, projectId, exportId) as unknown as Record<string, unknown> }));

  tool(
    "install_export",
    {
      title: "Install export into a folder",
      description: `Extracts a ready export ZIP into a new, empty folder under the allowed export root (PIXEL_STUDIO_MCP_EXPORT_ROOT, default ${path.join(os.tmpdir(), "pixel-studio-exports")}). Requires confirm: true. Never overwrites.`,
      input: z.strictObject({ ...P, exportId: Id, folder: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/), confirm: z.literal(true).optional() }),
      destructive: false,
    },
    async ({ projectId, exportId, folder, confirm }) => {
      const view = getExport(studio.db, projectId, exportId);
      if (view.state !== "ready") throw new DomainFailure("validation_failed", tx("A exportação ainda não está pronta", "The export is not ready yet"), { state: view.state });
      const root = exportRoot();
      const dest = path.join(root, folder);
      if (!confirm) needConfirmation(`write ${view.fileName} into ${dest}`, { destination: dest });
      await mkdir(dest, { recursive: true });
      if ((await readdir(dest)).length > 0) throw new DomainFailure("validation_failed", tx("A pasta de destino não está vazia", "The destination folder is not empty"), { destination: dest });
      const zip = readZip(new Uint8Array(await readFile(exportFilePath(studio.config.paths.exports, view))));
      for (const p of zip.paths) {
        if (p.endsWith("/")) continue;
        const target = path.resolve(dest, p);
        if (!target.startsWith(dest + path.sep)) throw new DomainFailure("validation_failed", tx("Caminho inválido no pacote", "Invalid path in the package"), { path: p });
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, zip.read(p));
      }
      return ok({ destination: dest, files: zip.paths.filter((p) => !p.endsWith("/")).length, fileName: view.fileName });
    },
  );

  // -------------------------------------------------------------------------
  // Media resources
  // -------------------------------------------------------------------------

  server.registerResource(
    "media",
    new ResourceTemplate("pixel-studio://projects/{projectId}/media/{fileId}", { list: undefined }),
    { title: "Revision media", description: "Bytes of a revision file (PNG frames, raw sheets, references)." },
    async (uri, vars) => {
      const projectId = String(vars.projectId);
      const fileId = String(vars.fileId);
      const row = studio.db.get<{ sha256: string; mime: string }>(
        `SELECT f.blob_sha256 AS sha256, b.mime FROM revision_files f JOIN blobs b ON b.sha256 = f.blob_sha256 JOIN asset_revisions r ON r.id = f.revision_id JOIN assets a ON a.id = r.asset_id WHERE f.id = :id AND a.project_id = :p`,
        { id: fileId, p: projectId },
      );
      if (!row) throw new DomainFailure("not_found", tx("Arquivo não encontrado", "File not found"));
      return { contents: [{ uri: uri.href, mimeType: row.mime, blob: Buffer.from(await studio.blobs.read(row.sha256)).toString("base64") }] };
    },
  );

  return server;
}
