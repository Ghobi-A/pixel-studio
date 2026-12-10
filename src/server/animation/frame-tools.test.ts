import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
import type { ClipPayload } from "@/contracts";
import { frameStats } from "@/domain/animation/frame-ops";
import { getRevision, listRevisions, reviewRevision, type RevisionView } from "../catalog/catalog";
import { decodePng } from "../equipment/png";
import type { DomainFailure } from "../errors";
import { alignClip, analyzeClip, editClipFrames, inbetweenClip } from "./frame-tools";
import { CELL, type HdFixture, hdFixture } from "./hd-fixture";
import { interpolatorCommand, runInterpolator, splitCommand } from "./interpolator";
import { characterReference, clipPreview, compareClips } from "./previews";
import { buildCorrectFramePlan } from "./temporal-plans";
import * as framesRoute from "@/app/api/v1/projects/[projectId]/animation/frames/route";

let fx: HdFixture;
let clip: RevisionView;

beforeEach(async () => {
  fx = await hdFixture();
  clip = await fx.generate();
});
afterEach(() => fx.close());

const payload = (r: RevisionView) => r.payload as ClipPayload;
async function frameRgba(r: RevisionView, frameId: string): Promise<Uint8Array> {
  const f = payload(r).frames.find((x) => x.frameId === frameId)!;
  const img = decodePng(await fx.studio.blobs.read(r.files.find((x) => x.fileKey === f.layers[0]!.fileId)!.sha256));
  expect([img.width, img.height]).toEqual(CELL);
  return img.data;
}
async function rejects(p: Promise<unknown>): Promise<DomainFailure> {
  try {
    await p;
  } catch (err) {
    return err as DomainFailure;
  }
  throw new Error("expected a failure");
}

describe("frame tools on a generated 256×224 clip", () => {
  it("analyses the clip and plans timing: grounded by processing, drifting sideways", async () => {
    const res = await analyzeClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, maxStepPx: 8 });
    expect(res.analysis.frames).toHaveLength(6);
    expect(res.layers).toEqual(["body"]);
    expect(res.analysis.loop.checked).toBe(false);
    // Processing anchors every frame on the ground line; the figure still drifts sideways.
    expect(res.analysis.alignment.groundSpreadYPx).toBe(0);
    expect(res.analysis.alignment.footSpreadXPx).toBeGreaterThanOrEqual(20);
    expect(res.plan.totalMs).toBe(480);
    expect(res.plan.proposedDurationsMs.reduce((a, b) => a + b, 0)).toBe(480);
    expect(res.plan.suggestions.length).toBeGreaterThan(0);
    const layered = await analyzeClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, partId: "vfx" });
    expect(layered.analysis.frames.every((f) => f.opaquePixels === 0)).toBe(true);
  });

  it("edits frames into a new candidate and is idempotent per request key", async () => {
    const edits = [{ op: "duplicate" as const, frameId: "f03" }, { op: "set_duration" as const, frameId: "f03-2", durationMs: 160 }, { op: "delete" as const, frameId: "f06" }];
    const a = await editClipFrames(fx.studio, fx.projectId, { clipRevisionId: clip.id, edits, requestKey: "edit-request-1" });
    expect(a.reused).toBe(false);
    expect(a.revision.status).toBe("candidate");
    expect(a.revision.predecessorId).toBe(clip.id);
    expect(payload(a.revision).frames.map((f) => [f.frameId, f.durationMs])).toEqual([["f01", 80], ["f02", 80], ["f03", 80], ["f03-2", 160], ["f04", 80], ["f05", 80]]);
    // The duplicate reuses the same stored pixels; the deleted frame's file is dropped.
    expect(await frameRgba(a.revision, "f03-2")).toEqual(await frameRgba(clip, "f03"));
    expect(a.revision.files.some((f) => f.fileKey === payload(clip).frames[5]!.layers[0]!.fileId)).toBe(false);
    expect((a.revision.technicalReport as { providerCalls: number; baseRevisionId: string }).providerCalls).toBe(0);
    expect((a.revision.technicalReport as { baseRevisionId: string }).baseRevisionId).toBe(fx.base.id);
    const again = await editClipFrames(fx.studio, fx.projectId, { clipRevisionId: clip.id, edits, requestKey: "edit-request-1" });
    expect([again.reused, again.revision.id]).toEqual([true, a.revision.id]);
    expect((await rejects(editClipFrames(fx.studio, fx.projectId, { clipRevisionId: clip.id, edits: [edits[0]!], requestKey: "edit-request-1" }))).code).toBe("idempotency_conflict");
    expect((await rejects(editClipFrames(fx.studio, fx.projectId, { clipRevisionId: clip.id, edits: [{ op: "delete", frameId: "nope" }] }))).code).toBe("validation_failed");
    const looped = await editClipFrames(fx.studio, fx.projectId, { clipRevisionId: clip.id, edits: [{ op: "move", frameId: "f06", toIndex: 0 }], playback: "loop" });
    expect(payload(looped.revision).playback).toBe("loop");
    // The source revision is never modified.
    expect(payload(getRevision(fx.studio.db, fx.projectId, clip.id)).frames).toHaveLength(6);
  });

  it("aligns every frame's ground contact to the pivot without resampling", async () => {
    const res = await alignClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, mode: "both", requestKey: "align-request-1" });
    expect(res.unchanged).toBe(false);
    const pivot = payload(res.revision).pivot;
    for (const f of payload(res.revision).frames) {
      const s = frameStats(f.frameId, await frameRgba(res.revision, f.frameId), CELL[0], CELL[1]);
      expect(Math.abs(s.foot![1] - pivot[1])).toBeLessThanOrEqual(0);
      expect(Math.abs(s.foot![0] - pivot[0])).toBeLessThanOrEqual(0.5);
    }
    // Same pixel count per frame: a translation, not a resample.
    const before = frameStats("f03", await frameRgba(clip, "f03"), CELL[0], CELL[1]).opaquePixels;
    expect(frameStats("f03", await frameRgba(res.revision, "f03"), CELL[0], CELL[1]).opaquePixels).toBe(before);
    expect((await alignClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, mode: "both", requestKey: "align-request-1" })).reused).toBe(true);
    const twice = await alignClip(fx.studio, fx.projectId, { clipRevisionId: res.revision.id, mode: "both" });
    expect(twice.unchanged).toBe(true);
    const anchored = await alignClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, mode: "foot", anchorPartId: "body" });
    expect(anchored.shifts.some(([dx]) => dx !== 0)).toBe(true);
    expect((await alignClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, mode: "ground" })).unchanged).toBe(true);
  });

  it("adds offline in-betweens as a candidate, keeping identity, alpha and total timing", async () => {
    const res = await inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, segments: [{ afterFrameId: "f01", count: 2 }], requestKey: "inbetween-request-1" });
    const frames = payload(res.revision).frames;
    expect(res.inserted).toEqual(["f01.1", "f01.2"]);
    expect(frames.map((f) => f.frameId).slice(0, 4)).toEqual(["f01", "f01.1", "f01.2", "f02"]);
    expect(frames.slice(0, 3).map((f) => f.durationMs)).toEqual([27, 27, 26]);
    expect(frames.reduce((a, f) => a + f.durationMs, 0)).toBe(480);
    // shift engine: the in-between is a key's exact pixels, moved; colour and alpha histograms match the key.
    const key = await frameRgba(clip, "f01");
    const mid = await frameRgba(res.revision, "f01.1");
    const histogram = (px: Uint8Array) => {
      const m = new Map<string, number>();
      for (let i = 0; i < px.length; i += 4) if (px[i + 3]) m.set(px.subarray(i, i + 4).join(","), (m.get(px.subarray(i, i + 4).join(",")) ?? 0) + 1);
      return m;
    };
    expect(histogram(mid)).toEqual(histogram(key));
    expect(mid).not.toEqual(key);
    expect(getRevision(fx.studio.db, fx.projectId, clip.id).status).toBe("candidate");
    expect((await inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, segments: [{ afterFrameId: "f01", count: 2 }], requestKey: "inbetween-request-1" })).reused).toBe(true);

    const auto = await inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, maxStepPx: 4, engine: "blend" });
    expect(auto.inserted.length).toBeGreaterThan(0);
    expect((await rejects(inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, maxStepPx: 256 }))).code).toBe("validation_failed");
    expect((await rejects(inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, segments: [{ afterFrameId: "f06", count: 1 }] }))).details).toMatchObject({ frameId: "f06" });
    expect((await rejects(inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, segments: [{ afterFrameId: "f01", count: 1 }], engine: "rife" }))).code).toBe("capability_missing");
  });

  it("returns real previews and compares revisions on a shared timeline", async () => {
    const sheet = await clipPreview(fx.studio, fx.projectId, { clipRevisionId: clip.id });
    expect([sheet.mime, sheet.width, sheet.height]).toEqual(["image/png", CELL[0] * 6, CELL[1]]);
    const frame = await clipPreview(fx.studio, fx.projectId, { clipRevisionId: clip.id, kind: "frame", frameId: "f02", scale: 2, background: "checker" });
    expect([frame.width, frame.height]).toEqual([CELL[0] * 2, CELL[1] * 2]);
    expect(decodePng(frame.bytes).data[3]).toBe(255);
    const wrapped = await clipPreview(fx.studio, fx.projectId, { clipRevisionId: clip.id, columns: 4 });
    expect([wrapped.width, wrapped.height]).toEqual([CELL[0] * 4, CELL[1] * 2]);
    const gif = await clipPreview(fx.studio, fx.projectId, { clipRevisionId: clip.id, kind: "gif" });
    expect([gif.mime, Buffer.from(gif.bytes.subarray(0, 6)).toString("latin1")]).toEqual(["image/gif", "GIF89a"]);
    expect((await rejects(clipPreview(fx.studio, fx.projectId, { clipRevisionId: clip.id, kind: "frame", frameId: "zz" }))).code).toBe("not_found");

    const smoother = (await inbetweenClip(fx.studio, fx.projectId, { clipRevisionId: clip.id, segments: [{ afterFrameId: "f02", count: 1 }, { afterFrameId: "f03", count: 1 }] })).revision;
    const cmp = await compareClips(fx.studio, fx.projectId, { clipRevisionId: smoother.id, otherRevisionId: clip.id, samples: 6 });
    expect([cmp.a.frames, cmp.b.frames, cmp.a.totalMs, cmp.b.totalMs]).toEqual([8, 6, 480, 480]);
    expect(cmp.a.maxStepDifference).toBeLessThanOrEqual(cmp.b.maxStepDifference);
    expect(cmp.samples).toHaveLength(6);
    expect(cmp.samples[0]).toMatchObject({ timeMs: 0, frameA: "f01", frameB: "f01", difference: 0 });
    expect([cmp.image.width, cmp.image.height]).toEqual([CELL[0] * 6, CELL[1] * 2]);

    const ref = await characterReference(fx.studio, fx.projectId, fx.base.id, "E");
    expect([ref.width, ref.height, ref.direction]).toEqual([...CELL, "E"]);
    expect((await characterReference(fx.studio, fx.projectId, fx.base.id, "N")).direction).toBe("E");
  });

  it("regenerating one frame sends its neighbours and the authoritative character reference", async () => {
    const r = listRevisions(fx.studio.db, fx.projectId, clip.assetId)[0]!;
    reviewRevision(fx.studio.db, fx.studio.clock, { projectId: fx.projectId, assetId: clip.assetId, revisionId: r.id, decision: "approve", reason: "test", expectedActiveRevisionId: null });
    const plan = buildCorrectFramePlan(fx.studio, fx.projectId, { operation: "correct_frame", providerProfileId: "or", clipRevisionId: clip.id, frameId: "f03", instruction: "raise the sword", mode: "candidate-composite" });
    expect(plan.plan.sources.map((s) => s.role)).toEqual(["source", "source", "source", "base"]);
    expect(plan.plan.sources[3]).toMatchObject({ revisionId: fx.base.id });
    expect(plan.plan.prompt.compiled).toMatch(/imagem 5 é a referência autoritativa/);
    const without = buildCorrectFramePlan(fx.studio, fx.projectId, { operation: "correct_frame", providerProfileId: "or", clipRevisionId: clip.id, frameId: "f03", instruction: "raise the sword", mode: "candidate-composite", useCharacterReference: false });
    expect(without.plan.sources.some((s) => s.role === "base")).toBe(false);
    expect(without.digest).not.toBe(plan.digest);
  });
});

describe("frames API route", () => {
  it("dispatches each action and maps results to statuses", async () => {
    const key = Symbol.for("pixel-studio.web");
    (globalThis as Record<symbol, unknown>)[key] = fx.studio;
    try {
      const post = (body: unknown) =>
        framesRoute.POST(new Request("http://127.0.0.1:3000/api/v1/x", { method: "POST", headers: { host: "127.0.0.1:3000", "content-type": "application/json", "accept-language": "en" }, body: JSON.stringify(body) }), { params: Promise.resolve({ projectId: fx.projectId }) });
      const analyzed = await post({ action: "analyze", clipRevisionId: clip.id });
      expect(analyzed.status).toBe(200);
      expect(((await analyzed.json()) as { analysis: { frames: unknown[] } }).analysis.frames).toHaveLength(6);
      const edited = await post({ action: "edit", clipRevisionId: clip.id, edits: [{ op: "duplicate", frameId: "f01" }], requestKey: "route-edit-0001" });
      expect(edited.status).toBe(201);
      expect((await post({ action: "edit", clipRevisionId: clip.id, edits: [{ op: "duplicate", frameId: "f01" }], requestKey: "route-edit-0001" })).status).toBe(200);
      expect((await post({ action: "align", clipRevisionId: clip.id, mode: "ground" })).status).toBe(200);
      expect((await post({ action: "inbetween", clipRevisionId: clip.id, segments: [{ afterFrameId: "f01", count: 1 }] })).status).toBe(201);
      const bad = await post({ action: "edit", clipRevisionId: clip.id, edits: [{ op: "delete", frameId: "zz" }] });
      expect([bad.status, ((await bad.json()) as { code: string }).code]).toEqual([422, "validation_failed"]);
      expect((await post({ action: "explode", clipRevisionId: clip.id })).status).toBe(422);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
    }
  });
});

describe("RIFE command adapter", () => {
  it("parses the configured command and runs it per pass", async () => {
    expect(splitCommand('"C:\\Program Files\\rife.exe" -0 {a} -1 {b} -o {out} -s {t}')).toEqual(["C:\\Program Files\\rife.exe", "-0", "{a}", "-1", "{b}", "-o", "{out}", "-s", "{t}"]);
    expect(interpolatorCommand({})).toBeNull();
    expect(interpolatorCommand({ PIXEL_STUDIO_RIFE_CMD: "rife -0 {a}" })).toBeNull();
    // A stand-in "model": copies input A to the output, so the result must equal A (colour and alpha passes recombined).
    const script = path.join(tmpdir(), `fake-rife-${process.pid}.cjs`);
    await writeFile(script, "const fs=require('fs');const a=process.argv.indexOf('-0');const o=process.argv.indexOf('-o');fs.copyFileSync(process.argv[a+1],process.argv[o+1]);");
    const env = { PIXEL_STUDIO_RIFE_CMD: `"${process.execPath}" "${script}" -0 {a} -1 {b} -o {out} -s {t}` };
    const a = new Uint8Array(4 * 4 * 4);
    a.set([200, 100, 50, 255], 0);
    a.set([10, 20, 30, 128], 20);
    const out = await runInterpolator(a, new Uint8Array(64), 4, 4, 0.5, env);
    expect([...out.subarray(0, 4)]).toEqual([200, 100, 50, 255]);
    expect(out[23]).toBe(128);
    expect(Math.abs(out[20]! - 10)).toBeLessThanOrEqual(2);
    const failing = { PIXEL_STUDIO_RIFE_CMD: `"${process.execPath}" -e "process.exit(3)" {a} {b} {out}` };
    await expect(runInterpolator(a, a, 4, 4, 0.5, failing)).rejects.toMatchObject({ code: "internal" });
  });
});
