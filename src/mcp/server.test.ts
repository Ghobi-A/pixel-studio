import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
import { decodePng } from "@/server/equipment/png";
import { type HdFixture, hdFixture } from "@/server/animation/hd-fixture";
import { startHttp } from "./http";
import { createMcpServer } from "./server";

let fx: HdFixture;
let client: Client;
let exportRoot: string;

beforeEach(async () => {
  fx = await hdFixture();
  exportRoot = await mkdtemp(path.join(tmpdir(), "pixel-mcp-export-"));
  process.env.PIXEL_STUDIO_MCP_EXPORT_ROOT = exportRoot;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(fx.studio).connect(a);
  client = new Client({ name: "test", version: "1" });
  await client.connect(b);
});
afterEach(async () => {
  await client.close();
  await fx.close();
  delete process.env.PIXEL_STUDIO_MCP_EXPORT_ROOT;
  await rm(exportRoot, { recursive: true, force: true });
});

type Result = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { type: string; data?: string; mimeType?: string; text?: string }[] };
async function call(name: string, args: Record<string, unknown> = {}): Promise<Result> {
  return (await client.callTool({ name, arguments: args })) as Result;
}
async function data<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await call(name, args);
  if (r.isError) throw new Error(`${name}: ${r.content[0]!.text}`);
  return r.structuredContent as T;
}
async function failure(name: string, args: Record<string, unknown>) {
  const r = await call(name, args);
  expect(r.isError).toBe(true);
  return (r.structuredContent as { error: { code: string; message: string; details?: Record<string, unknown> } }).error;
}
const imageOf = (r: Result) => r.content.find((c) => c.type === "image")!;
async function drain() {
  while (await fx.studio.runner().runOnce()) {
    /* drain */
  }
}

describe("Pixel Studio MCP server", () => {
  it("drives discovery → plan → offline candidate → preview → compare → approve → Godot export", async () => {
    const p = fx.projectId;
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["list_characters", "inspect_animation", "plan_animation_timing", "inbetween_animation", "compare_revisions", "submit_generation", "review_revision", "export_package", "install_export"]));
    expect((await data("list_projects")).projects).toEqual([{ projectId: p, name: "Crestbound battlers" }]);
    expect(Object.keys(await data("studio_health"))).toContain("worker");

    // 1. Discover the character and its reference.
    const { characters } = await data<{ characters: { name: string; approvedRevisionId: string; views: string[] }[] }>("list_characters", { projectId: p, query: "KAI" });
    const kai = characters.find((c) => c.approvedRevisionId === fx.base.id)!;
    expect(kai.views).toEqual(["E"]);
    expect((await data<{ characters: unknown[] }>("list_characters", { projectId: p, query: "nobody" })).characters).toEqual([]);
    const ref = await call("get_character_reference", { projectId: p, baseRevisionId: kai.approvedRevisionId, direction: "E" });
    expect(decodePng(Buffer.from(imageOf(ref).data!, "base64")).width).toBe(256);

    // 2. Generate through MCP (offline fake provider): preview, confirmation, digest check, job.
    const plan = { operation: "animate_text", providerProfileId: "or", baseRevisionId: fx.base.id, direction: "E", actionText: "flaming sword attack", durationsMs: [80, 80, 80, 80, 80, 80], playback: "once" };
    const preview = await data<{ planDigest: string; estimate: unknown }>("preview_generation", { projectId: p, plan });
    expect(preview.planDigest).toHaveLength(64);
    expect(fx.providerCalls()).toBe(0);
    const unconfirmed = await failure("submit_generation", { projectId: p, plan, planDigest: preview.planDigest });
    expect(unconfirmed.details).toMatchObject({ confirmationRequired: true });
    expect((await failure("submit_generation", { projectId: p, plan, planDigest: "0".repeat(64), confirm: true })).code).toBe("idempotency_conflict");
    const submitted = await data<{ job: { jobId: string }; created: boolean }>("submit_generation", { projectId: p, plan, planDigest: preview.planDigest, confirm: true });
    expect(submitted.created).toBe(true);
    expect((await data<{ created: boolean }>("submit_generation", { projectId: p, plan, planDigest: preview.planDigest, confirm: true })).created).toBe(false);
    await drain();
    expect(fx.providerCalls()).toBe(1);
    const job = (await data<{ job: { state: string; result: { revisionIds: string[] } } }>("get_job", { projectId: p, jobId: submitted.job.jobId })).job;
    expect(job.state).toBe("succeeded");
    expect((await data<{ jobs: unknown[] }>("list_jobs", { projectId: p })).jobs).toHaveLength(1);
    expect((await failure("cancel_job", { projectId: p, jobId: submitted.job.jobId })).details).toMatchObject({ confirmationRequired: true });
    const r1 = job.result.revisionIds[0]!;

    // 3. Inspect and plan.
    const anims = await data<{ clips: { name: string; revisions: { revisionId: string; files: { uri: string }[] }[] }[] }>("list_animations", { projectId: p, character: "kai warrior · idle · frame-0" });
    expect(anims.clips.map((c) => c.name)).toEqual(["kai warrior · idle · frame-0 · flaming_sword_attack · E"]);
    const inspect = await data<{ analysis: { frames: unknown[] }; layers: string[] }>("inspect_animation", { projectId: p, clipRevisionId: r1 });
    expect([inspect.analysis.frames.length, inspect.layers]).toEqual([6, ["body"]]);
    const timing = await data<{ plan: { totalMs: number; proposedDurationsMs: number[] } }>("plan_animation_timing", { projectId: p, clipRevisionId: r1, maxStepPx: 6 });
    expect(timing.plan.totalMs).toBe(480);

    // 4. Offline candidates: align, in-betweens, impact hold.
    const aligned = await data<{ revision: { revisionId: string } }>("align_animation", { projectId: p, clipRevisionId: r1, mode: "foot", requestKey: "mcp-align-0001" });
    const smooth = await data<{ revision: { revisionId: string; status: string; frames: number; totalMs: number }; inserted: string[] }>("inbetween_animation", { projectId: p, clipRevisionId: aligned.revision.revisionId, segments: [{ afterFrameId: "f02", count: 1 }, { afterFrameId: "f03", count: 1 }], requestKey: "mcp-inbetween-0001" });
    expect([smooth.revision.status, smooth.revision.frames, smooth.revision.totalMs]).toEqual(["candidate", 8, 480]);
    const retimed = await data<{ revision: { revisionId: string } }>("retime_animation", { projectId: p, clipRevisionId: smooth.revision.revisionId, durationsMs: [60, 50, 50, 50, 50, 80, 70, 70] });
    const edited = await data<{ revision: { frames: number } }>("edit_animation_frames", { projectId: p, clipRevisionId: retimed.revision.revisionId, edits: [{ op: "duplicate", frameId: "f06" }] });
    expect(edited.revision.frames).toBe(9);
    expect((await data<{ preview: boolean }>("reprocess_animation", { projectId: p, clipRevisionId: r1, processing: { mode: "native_detail" } })).preview).toBe(true);
    expect((await data<{ revision: { number: number } }>("restore_revision", { projectId: p, clipRevisionId: r1 })).revision.number).toBeGreaterThan(1);

    // 5. Visual previews as real image content.
    const gif = await call("preview_animation", { projectId: p, clipRevisionId: retimed.revision.revisionId, kind: "gif" });
    expect(imageOf(gif).mimeType).toBe("image/gif");
    expect(Buffer.from(imageOf(gif).data!, "base64").subarray(0, 6).toString("latin1")).toBe("GIF89a");

    // 6. Compare against the original.
    const cmp = await call("compare_revisions", { projectId: p, clipRevisionId: retimed.revision.revisionId, otherRevisionId: r1, samples: 4 });
    expect((cmp.structuredContent as { a: { frames: number }; b: { frames: number } }).a.frames).toBe(8);
    expect(decodePng(Buffer.from(imageOf(cmp).data!, "base64")).height).toBe(224 * 2);

    // 7. Explicit approval, then a validated Godot export installed into a temporary folder.
    expect((await failure("review_revision", { projectId: p, revisionId: retimed.revision.revisionId, decision: "approve" })).details).toMatchObject({ confirmationRequired: true });
    expect((await failure("review_revision", { projectId: p, revisionId: r1, decision: "reject", confirm: true })).message).toMatch(/reason/);
    await data("review_revision", { projectId: p, revisionId: retimed.revision.revisionId, decision: "approve", confirm: true });
    expect((await failure("export_package", { projectId: p, revisionIds: [retimed.revision.revisionId] })).details).toMatchObject({ confirmationRequired: true });
    expect((await failure("export_package", { projectId: p, revisionIds: [r1], confirm: true })).code).toBe("coverage_incomplete");
    const exp = await data<{ export: { id: string } }>("export_package", { projectId: p, revisionIds: [retimed.revision.revisionId], profile: "godot-v1", confirm: true });
    expect((await failure("install_export", { projectId: p, exportId: exp.export.id, folder: "kai" })).details).toMatchObject({ state: "pending" });
    await drain();
    expect((await data<{ export: { state: string } }>("get_export", { projectId: p, exportId: exp.export.id })).export.state).toBe("ready");
    expect((await failure("install_export", { projectId: p, exportId: exp.export.id, folder: "kai" })).details).toMatchObject({ confirmationRequired: true });
    const installed = await data<{ destination: string; files: number }>("install_export", { projectId: p, exportId: exp.export.id, folder: "kai", confirm: true });
    expect(installed.destination).toBe(path.join(exportRoot, "kai"));
    expect(existsSync(path.join(installed.destination, "manifest.json"))).toBe(true);
    const manifest = JSON.parse(readFileSync(path.join(installed.destination, "manifest.json"), "utf8")) as { profile?: string };
    expect(manifest).toBeTruthy();
    expect((await failure("install_export", { projectId: p, exportId: exp.export.id, folder: "kai", confirm: true })).message).toMatch(/not empty/);

    // Media resources serve real bytes.
    const uri = anims.clips[0]!.revisions[0]!.files[0]!.uri;
    const res = await client.readResource({ uri });
    expect((res.contents[0] as { blob: string }).blob.length).toBeGreaterThan(100);
    await expect(client.readResource({ uri: `pixel-studio://projects/${p}/media/missing` })).rejects.toThrow();
    expect(fx.providerCalls()).toBe(1);
  });

  it("returns structured errors", async () => {
    expect((await failure("inspect_animation", { projectId: fx.projectId, clipRevisionId: "rev_missing" })).code).toBe("not_found");
    // Schema violations are rejected by the SDK before any service runs.
    for (const [name, args] of [["edit_animation_frames", { projectId: fx.projectId, clipRevisionId: "x", edits: [] }], ["list_characters", { projectId: 5 }]] as const) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/validation/i);
    }
  });
});

describe("Streamable HTTP transport", () => {
  let server: Server;
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it("requires a bearer token and loopback host, then serves tools", async () => {
    const token = "t".repeat(32);
    await expect(startHttp(fx.studio, { port: 0, token: "short" })).rejects.toThrow(/at least 24/);
    server = await startHttp(fx.studio, { port: 0, token });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await fetch(url, { method: "POST", headers, body })).status).toBe(401);
    expect((await fetch(url, { method: "POST", headers: { ...headers, authorization: `Bearer ${"x".repeat(32)}` }, body })).status).toBe(401);
    expect((await fetch(url, { method: "POST", headers: { ...headers, authorization: `Bearer ${token}`, origin: "https://evil.example" }, body })).status).toBe(403);
    expect((await fetch(url.replace("/mcp", "/other"), { method: "POST", headers, body })).status).toBe(404);
    expect((await fetch(url, { method: "GET", headers: { authorization: `Bearer ${token}` } })).status).toBe(405);

    const http = new Client({ name: "http-test", version: "1" });
    await http.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    expect((await http.listTools()).tools.length).toBeGreaterThan(20);
    const r = (await http.callTool({ name: "list_projects", arguments: {} })) as Result;
    expect((r.structuredContent as { projects: unknown[] }).projects).toHaveLength(1);
    await http.close();
  });
});
