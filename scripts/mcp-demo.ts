/* eslint-disable @typescript-eslint/no-explicit-any -- demo script reading loosely typed MCP structured content */
/**
 * MCP-driven animation workflow over stdio, against a COPY of the data directory:
 * discover → inspect → motion/timing plan → offline smoother candidate → previews → compare with the
 * approved revision → approve (copy only) → Godot export → install into a temporary folder.
 *
 * Never calls a provider. Refuses to run the export job if any non-export job is queued.
 *
 *    PIXEL_STUDIO_DATA_DIR=<copy> npx tsx scripts/mcp-demo.ts <character query> <clip query> <outDir> [baseline revision id]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { JobRunner } from "@/server/jobs/runner";
import { openStudio } from "@/server/studio";

const [characterQuery = "kai warrior", clipQuery = "flaming_sword", outDir = "mcp-demo-out", baselineId] = process.argv.slice(2);
const dataDir = process.env.PIXEL_STUDIO_DATA_DIR;
if (!dataDir || path.resolve(dataDir) === path.resolve("data")) throw new Error("Set PIXEL_STUDIO_DATA_DIR to a copy of the data directory, never ./data");
mkdirSync(outDir, { recursive: true });
const exportRoot = path.resolve(outDir, "godot");

const client = new Client({ name: "pixel-studio-demo", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/mcp/main.ts"], env: { ...process.env, PIXEL_STUDIO_MCP_EXPORT_ROOT: exportRoot } as Record<string, string>, stderr: "inherit" }));

type R = { isError?: boolean; structuredContent?: Record<string, any>; content: { type: string; data?: string; mimeType?: string }[] };
async function call(name: string, args: Record<string, unknown> = {}, save?: string) {
  const r = (await client.callTool({ name, arguments: args })) as R;
  if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent)}`);
  const img = r.content.find((c) => c.type === "image");
  if (save && img) writeFileSync(path.join(outDir, save), Buffer.from(img.data!, "base64"));
  return r.structuredContent!;
}
const log = (step: string, v: unknown) => console.log(`\n## ${step}\n${JSON.stringify(v, null, 1)}`);

// 1. Discover
const { projects } = await call("list_projects");
let found: { projectId: string; character: any } | null = null;
for (const p of projects) {
  const { characters } = await call("list_characters", { projectId: p.projectId, query: characterQuery });
  if (characters.length) found = { projectId: p.projectId, character: characters[0] };
}
if (!found) throw new Error("character not found");
const projectId = found.projectId;
log("character", found.character);
await call("get_character_reference", { projectId, baseRevisionId: found.character.approvedRevisionId, direction: found.character.views[0] }, "reference.png");
const { clips } = await call("list_animations", { projectId, character: found.character.name });
const clip = clips.find((c: any) => c.name.includes(clipQuery));
const approved = clip.revisions.find((r: any) => (baselineId ? r.revisionId === baselineId : r.status === "approved"));
log("clip", { name: clip.name, revisions: clip.revisions.map((r: any) => [r.number, r.status, r.revisionId]) });

// 2. Inspect and plan
const inspect = await call("inspect_animation", { projectId, clipRevisionId: approved.revisionId });
const plan = await call("plan_animation_timing", { projectId, clipRevisionId: approved.revisionId });
log("inspection", { loop: inspect.analysis.loop, alignment: inspect.analysis.alignment, transitions: inspect.analysis.transitions });
log("timing plan", plan.plan);

// 3. Candidate, offline: ground alignment, local in-betweens only where the change is travel (not a new pose),
//    then the planned impact hold at constant length. Pose changes need generated in-betweens (quota) instead.
const aligned = await call("align_animation", { projectId, clipRevisionId: approved.revisionId, mode: "ground", requestKey: `demo-align-${approved.revisionId}` });
const segments = plan.plan.suggestions.filter((s: any) => s.localInbetweens > 0 && !s.poseChange).map((s: any) => ({ afterFrameId: s.afterFrameId, count: Math.min(3, s.localInbetweens) }));
let candidate = aligned.revision.revisionId;
if (segments.length) candidate = (await call("inbetween_animation", { projectId, clipRevisionId: candidate, segments, requestKey: `demo-inbetween-${approved.revisionId}` })).revision.revisionId;
const needAi = plan.plan.suggestions.filter((s: any) => s.poseChange).map((s: any) => `${s.afterFrameId}→${s.beforeFrameId}`);
if (!segments.length) candidate = (await call("retime_animation", { projectId, clipRevisionId: candidate, durationsMs: plan.plan.proposedDurationsMs })).revision.revisionId;
log("AI in-betweens recommended (not run: needs quota approval)", needAi);
const ins = await call("inspect_animation", { projectId, clipRevisionId: candidate });
log("candidate", { revisionId: candidate, frames: ins.analysis.frames.length });

// 4. Previews and comparison
await call("preview_animation", { projectId, clipRevisionId: candidate, kind: "gif", background: "checker" }, "candidate.gif");
await call("preview_animation", { projectId, clipRevisionId: approved.revisionId, kind: "gif", background: "checker" }, "approved.gif");
await call("preview_animation", { projectId, clipRevisionId: candidate, kind: "sheet", columns: 4 }, "candidate-sheet.png");
const cmp = await call("compare_revisions", { projectId, clipRevisionId: candidate, otherRevisionId: approved.revisionId, samples: 8 }, "compare.png");
log("comparison (a = candidate, b = approved)", { a: cmp.a, b: cmp.b });

// 5. Approve in the COPY and export to a temporary Godot-compatible folder.
await call("review_revision", { projectId, revisionId: candidate, decision: "approve", confirm: true });
const exp = await call("export_package", { projectId, revisionIds: [candidate], profile: "godot-v1", confirm: true });
const studio = openStudio();
const others = projects.flatMap((p: any) => studio.queue.list(p.projectId, { active: true })).filter((j: { kind: string }) => j.kind !== "export");
if (others.length) throw new Error(`Refusing to run the worker: other jobs are queued ${JSON.stringify(others)}`);
const runner = new JobRunner({ ...studio, log: () => {} }, { workerId: "mcp-demo", heartbeatMs: Math.floor(studio.queue.options.leaseMs / 3) });
while (await runner.runOnce()) {
  /* only the export job is queued */
}
log("export", (await call("get_export", { projectId, exportId: exp.export.id })).export);
log("installed", await call("install_export", { projectId, exportId: exp.export.id, folder: "kai_warrior", confirm: true }));
await client.close();
