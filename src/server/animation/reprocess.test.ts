import { loadConfig } from "@/server/config";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ClipPayload } from "@/contracts";
import { createImage, encodePng, getPixel, type Rgba, type RgbaImage, setPixel } from "@/lib/media/png";
import { createProject, getRevision, listAssets, listRevisions, reviewRevision, type RevisionView } from "../catalog/catalog";
import { decodePng } from "../equipment/png";
import { buildPortablePackage } from "../export/package";
import { godotTarget } from "../export/targets/godot";
import { repositoryImport } from "../library/repository-import";
import { saveProfile } from "../providers/profiles";
import { makeTestStudio, type TestStudio } from "../testing";
import { buildAnimateTextPlan } from "./plans";
import { inspectClip, reprocessClip, restoreClipRevision } from "./reprocess";
import { retimeClipRevision, runAnimation } from "./service";

/**
 * High-resolution rectangular sprites (256×224, Crestbound-style battlers) through the sheet route,
 * then non-destructive reprocessing of the kept raw sheet. The image provider is a local HTTP fake
 * (OpenRouter shape): offline, deterministic, no credits.
 */

const PYTHON = loadConfig().python;
const CELL: [number, number] = [256, 224];
const ANCHOR: [number, number] = [123.5, 216];
const SHEET_SCALE = 2;

let server: Server;
let baseUrl = "";
let providerCalls = 0;
let sheetBytes: Uint8Array = new Uint8Array();

beforeAll(async () => {
  server = createServer(async (req, res) => {
    for await (const _ of req) void _;
    providerCalls++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: Buffer.from(sheetBytes).toString("base64") }], usage: { cost: 0.01 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.TEST_PROVIDER_KEY = "test-key";
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

/**
 * Detailed figure with feet on (fx, ground): a smooth vertical/horizontal gradient (hundreds of colours, as in
 * painted JRPG sprites), a provider-style 252 matte, a semi-transparent glow column (alpha 128) and faint haze.
 */
function figure(img: RgbaImage, fx: number, ground: number, height: number, width: number) {
  const top = ground - height;
  for (let y = top; y < ground; y++) {
    for (let x = fx - width / 2; x < fx + width / 2; x++) {
      const t = (y - top) / height;
      const u = (x - (fx - width / 2)) / width;
      setPixel(img, x, y, [Math.round(60 + 150 * t), Math.round(40 + 120 * u), Math.round(150 - 80 * t), 252]);
    }
  }
  const glow = Math.round(width / 4);
  for (let y = top + Math.round(height / 4); y < top + Math.round(height / 2); y++) {
    for (let x = fx + width / 2; x < fx + width / 2 + glow; x++) setPixel(img, x, y, [255, 170, 40, 128]);
  }
  for (let y = top; y < top + 6; y++) for (let x = fx - width; x < fx - width / 2 - 4; x++) setPixel(img, x, y, [255, 255, 255, 6]);
}

function baseFrame(): RgbaImage {
  const img = createImage(...CELL);
  figure(img, 124, ANCHOR[1], 150, 40);
  return img;
}

/** Provider sheet: 3×2 grid at twice the cell resolution, one figure per cell, the third jumping. */
function providerSheet(): Uint8Array {
  const [cw, ch] = [CELL[0] * SHEET_SCALE, CELL[1] * SHEET_SCALE];
  const img = createImage(cw * 3, ch * 2);
  for (let i = 0; i < 6; i++) {
    const [c, r] = [i % 3, Math.floor(i / 3)];
    figure(img, c * cw + 240 + i * 4, (r + 1) * ch - 20 - (i === 2 ? 24 : 0), 300, 80);
  }
  return encodePng(img);
}

let studio: TestStudio;
let root: string;
let projectId: string;

beforeEach(async () => {
  studio = makeTestStudio();
  projectId = createProject(studio.db, studio.clock, { name: "Crestbound battlers" }).id;
  root = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-hd-repo-")));
  await mkdir(path.join(root, "cast"), { recursive: true });
  const sheet = createImage(CELL[0] * 2, CELL[1]);
  const frame = baseFrame();
  for (let x = 0; x < 2; x++) for (let y = 0; y < CELL[1]; y++) for (let fx = 0; fx < CELL[0]; fx++) setPixel(sheet, x * CELL[0] + fx, y, getPixel(frame, fx, y));
  await writeFile(path.join(root, "cast", "kai_warrior.png"), encodePng(sheet));
  await writeFile(
    path.join(root, "cast", "kai_warrior.json"),
    JSON.stringify({ frame_width: CELL[0], frame_height: CELL[1], columns: 2, frame_count: 2, anchor: ANCHOR, native_facing: "right", body_height: 148, states: { idle: { start: 0, frame_count: 2, fps: 6, loop: true } } }),
  );
  saveProfile(studio.db, studio.clock, {
    id: "or",
    name: "Fake image route",
    transport: "openrouter_images",
    baseUrl: `${baseUrl}/api/v1`,
    secretRef: "TEST_PROVIDER_KEY",
    model: "openai/gpt-image-1-mini",
    config: { maxReferences: 16, transparent: true, pricePerImageUsd: 0.01 },
  });
  sheetBytes = providerSheet();
  providerCalls = 0;
});
afterEach(async () => {
  studio.cleanup();
  await rm(root, { recursive: true, force: true });
});

async function importBase(): Promise<RevisionView> {
  const source = { kind: "directory" as const, location: root, directory: "cast", branch: "" };
  const preview = await repositoryImport(studio, projectId, { action: "preview", source });
  if (!("sheets" in preview) || !preview.sheets) throw new Error("Expected a preview");
  await repositoryImport(studio, projectId, { action: "import", source, sheet: { path: "cast/kai_warrior.png", digest: preview.sheets[0]!.digest! } });
  const clip = listAssets(studio.db, projectId).find((a) => a.kind === "clip")!;
  const imported = listRevisions(studio.db, projectId, clip.id)[0]!;
  const saved = await repositoryImport(studio, projectId, { action: "reference", clipRevisionId: imported.id, frameId: "frame-0" });
  if (!("revisionId" in saved)) throw new Error("Expected a reference");
  return getRevision(studio.db, projectId, saved.revisionId);
}

const textPlan = (baseRevisionId: string, extra: Record<string, unknown> = {}) => ({
  operation: "animate_text" as const,
  providerProfileId: "or",
  baseRevisionId,
  direction: "E" as const,
  actionText: "flaming sword attack",
  durationsMs: [80, 80, 80, 80, 80, 80],
  playback: "once" as const,
  ...extra,
});

async function generate(baseRevisionId: string, extra: Record<string, unknown> = {}): Promise<RevisionView> {
  const run = runAnimation(studio, projectId, { plan: textPlan(baseRevisionId, extra) });
  while (await studio.runner().runOnce()) {
    /* drain */
  }
  const job = studio.queue.get(run.job.id)!;
  expect([job.state, job.error_json]).toEqual(["succeeded", null]);
  return getRevision(studio.db, projectId, (JSON.parse(job.result_json!) as { revisionIds: string[] }).revisionIds[0]!);
}

interface FrameStats {
  size: [number, number];
  partialAlpha: number;
  colors: number;
  bottom: number;
  top: number;
}

async function frameStats(revision: RevisionView, frameId: string): Promise<FrameStats> {
  const key = (revision.payload as ClipPayload).frames.find((f) => f.frameId === frameId)!.layers[0]!.fileId;
  return statsOf(await studio.blobs.read(revision.files.find((f) => f.fileKey === key)!.sha256));
}

function statsOf(bytes: Uint8Array): FrameStats {
  const img = decodePng(bytes);
  const colors = new Set<string>();
  let partialAlpha = 0;
  let [top, bottom] = [img.height, -1];
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const [r, g, b, a] = getPixel(img, x, y) as Rgba;
      if (!a) continue;
      colors.add(`${r},${g},${b},${a}`);
      if (a < 255) partialAlpha++;
      if (a >= 128) [top, bottom] = [Math.min(top, y), Math.max(bottom, y + 1)];
    }
  }
  return { size: [img.width, img.height], partialAlpha, colors: colors.size, bottom, top };
}

const dataBytes = (url: string) => new Uint8Array(Buffer.from(url.replace(/^data:image\/png;base64,/, ""), "base64"));

describe.skipIf(!existsSync(PYTHON))("high-resolution sprites and non-destructive reprocessing", () => {
  it("keeps 256×224 cells, recovers native detail from the raw sheet without a provider call, and restores revisions", async () => {
    const base = await importBase();
    expect(base.payload).toMatchObject({ logicalSize: CELL });

    // Automatic (historical behaviour): binary alpha, block-majority scale.
    const automatic = await generate(base.id);
    expect(providerCalls).toBe(1);
    const autoReport = automatic.technicalReport as { processing: { mode: string }; frames: { receivedSize: number[] }[] };
    expect(autoReport.processing).toEqual({ mode: "automatic" });
    expect(autoReport.frames[0]!.receivedSize).toEqual([CELL[0] * 3 * SHEET_SCALE, CELL[1] * 2 * SHEET_SCALE]);
    const raw = automatic.files.find((f) => f.role === "raw")!;
    const autoStats = await frameStats(automatic, "f01");
    expect(autoStats.size).toEqual(CELL);
    expect(autoStats.partialAlpha).toBe(0);

    // Native detail: same raw bytes, new candidate, alpha and gradients kept, feet on the base ground line.
    const native = await reprocessClip(studio, projectId, { clipRevisionId: automatic.id, processing: { mode: "native_detail" } });
    if (native.preview) throw new Error("Expected a published revision");
    expect(providerCalls).toBe(1);
    const nr = native.revision;
    expect(nr).toMatchObject({ status: "candidate", origin: "local_process", predecessorId: automatic.id, number: automatic.number + 1 });
    expect(nr.files.find((f) => f.role === "raw")!.sha256).toBe(raw.sha256);
    expect(nr.technicalReport).toMatchObject({ operation: "reprocess_animation", providerCalls: 0, processing: { mode: "native_detail" }, sourceRevisionId: automatic.id });
    const nativeStats = await frameStats(nr, "f01");
    expect(nativeStats.size).toEqual(CELL);
    expect(nativeStats.partialAlpha).toBeGreaterThan(350); // the 10×37 px glow column at alpha 128 survives
    expect(nativeStats.colors).toBeGreaterThan(autoStats.colors);
    expect(nativeStats.bottom).toBe(ANCHOR[1]);
    expect(nativeStats.bottom - nativeStats.top).toBeGreaterThanOrEqual(148);
    const jump = await frameStats(nr, "f03");
    expect(jump.bottom).toBe(ANCHOR[1] - 12); // the drawn 24 px jump at half scale is preserved
    const sheetReport = native.sheet as { alpha: { cleared: number; partialOut: number }; resampling: { method: string } };
    expect(sheetReport.resampling.method).toBe("smooth");
    expect(sheetReport.alpha.cleared).toBeGreaterThan(0); // faint haze removed
    expect(native.steps).toContainEqual({ operation: "unzoom", skipped: true, reason: "native_detail" });

    // The source revision is untouched.
    const reread = getRevision(studio.db, projectId, automatic.id);
    expect(reread.files.map((f) => f.sha256)).toEqual(automatic.files.map((f) => f.sha256));
    expect(reread.status).toBe("candidate");

    // Preview: strict pixel art with a shared 8-colour palette and a manual nudge; nothing is published.
    const before = listRevisions(studio.db, projectId, automatic.assetId).length;
    const strict = await reprocessClip(studio, projectId, {
      clipRevisionId: automatic.id,
      processing: { mode: "strict_pixel_art", paletteColors: 8, frameOffsets: [{ frameId: "f02", offset: [5, 0] }] },
      preview: true,
    });
    if (!strict.preview) throw new Error("Expected a preview");
    expect(listRevisions(studio.db, projectId, automatic.assetId)).toHaveLength(before);
    expect(strict.frames.map((f) => f.frameId)).toEqual(["f01", "f02", "f03", "f04", "f05", "f06"]);
    const strictStats = statsOf(dataBytes(strict.frames[0]!.src));
    expect(strictStats.partialAlpha).toBe(0);
    expect(strictStats.colors).toBeLessThanOrEqual(8);
    expect((strict.sheet as { frames: { frameId: string; nudge?: number[] }[] }).frames.find((f) => f.frameId === "f02")!.nudge).toEqual([5, 0]);
    expect(providerCalls).toBe(1);

    // Manual scale: half the measured size.
    const scaled = await reprocessClip(studio, projectId, { clipRevisionId: automatic.id, processing: { mode: "native_detail", scale: 0.25 }, preview: true });
    if (!scaled.preview) throw new Error("Expected a preview");
    const scaledStats = statsOf(dataBytes(scaled.frames[0]!.src));
    expect(scaledStats.bottom - scaledStats.top).toBe(75);

    // A retimed revision still finds its generation; restore publishes the automatic frames again.
    const retimed = retimeClipRevision(studio, projectId, { clipRevisionId: nr.id, durationsMs: [60, 60, 120, 120, 60, 60] }).revision;
    const again = await reprocessClip(studio, projectId, { clipRevisionId: retimed.id, processing: { mode: "native_detail" } });
    if (again.preview) throw new Error("Expected a published revision");
    expect((again.revision.payload as ClipPayload).frames.map((f) => f.durationMs)).toEqual([60, 60, 120, 120, 60, 60]);
    expect(again.revision.files.find((f) => f.fileKey === "frame-f01")!.sha256).toBe(nr.files.find((f) => f.fileKey === "frame-f01")!.sha256);
    const restored = restoreClipRevision(studio, projectId, { clipRevisionId: automatic.id });
    expect(restored.unchanged).toBe(false);
    expect(restored.revision.files.map((f) => f.sha256).sort()).toEqual(automatic.files.map((f) => f.sha256).sort());
    expect(restored.revision.technicalReport).toMatchObject({ operation: "restore", restoredFromRevisionId: automatic.id, providerCalls: 0 });
    expect(restoreClipRevision(studio, projectId, { clipRevisionId: restored.revision.id }).unchanged).toBe(true);
    const fromRestored = await reprocessClip(studio, projectId, { clipRevisionId: restored.revision.id, processing: { mode: "native_detail" }, preview: true });
    expect(fromRestored.preview).toBe(true);

    // Inspection for the comparison workspace.
    const inspected = inspectClip(studio, projectId, nr.id);
    expect(inspected).toMatchObject({
      cell: CELL,
      pivot: [124, 216],
      raw: { size: [CELL[0] * 3 * SHEET_SCALE, CELL[1] * 2 * SHEET_SCALE] },
      reprocessable: { ok: true },
      recommendation: { mode: "native_detail" },
      grid: { skipped: true },
      processing: { mode: "native_detail" },
    });
    expect(inspected.reference?.fileId).toBeTruthy();
    expect(inspected.history.map((h) => [h.number, h.operation, h.mode])).toEqual([
      [2, "reprocess_animation", "native_detail"],
      [1, "animate_text", "automatic"],
    ]);
    expect(providerCalls).toBe(1);

    // Godot: separately named export of the approved native revision keeps size, timing, playback, facing and the fractional anchor.
    reviewRevision(studio.db, studio.clock, { projectId, assetId: nr.assetId, revisionId: nr.id, decision: "approve", reason: null, expectedActiveRevisionId: null });
    const pkg = await buildPortablePackage(studio.db, studio.blobs, projectId, [nr.id]);
    expect(pkg.repositoryDerivedClips.get(nr.id)).toEqual({ anchor: ANCHOR, frame: CELL });
    const files = await godotTarget.build({
      manifest: pkg.manifest, sourceFiles: pkg.files, selected: new Set([nr.id]), projectName: "Kai native detail validation",
      repositoryDerivedClips: pkg.repositoryDerivedClips, workDir: root, python: studio.config.python, timeoutMs: 20_000, signal: new AbortController().signal,
    });
    const scene = new TextDecoder().decode(files.find((f) => f.path.endsWith(`-${nr.id}.tscn`))!.bytes);
    expect(scene).toContain("metadata/logical_size = Vector2i(256, 224)");
    expect(scene).toContain("metadata/pivot = Vector2(123.5, 216)");
    expect(scene).toContain('metadata/playback = "once"');
    expect(scene).toContain('metadata/direction = "E"');
    expect(scene).toContain("loop_mode = 0");
    expect(scene).toContain("length = 0.48");
    const dropIn = files.filter((f) => f.path.startsWith("godot/crestbound-drop-in/"));
    const json = JSON.parse(new TextDecoder().decode(dropIn.find((f) => f.path.endsWith(".json"))!.bytes));
    expect(json).toMatchObject({ frame_width: 256, frame_height: 224, frame_count: 6, anchor: ANCHOR, native_facing: "right" });
    expect(Object.values(json.states)).toEqual([{ start: 0, count: 6, fps: 12.5, loop: false }]);
    const packed = decodePng(dropIn.find((f) => f.path.endsWith(".png"))!.bytes);
    expect([packed.width, packed.height]).toEqual([256 * 6, 224]);
    expect(getPixel(packed, 0, 0)[3]).toBe(0);
    expect(statsOf(dropIn.find((f) => f.path.endsWith(".png"))!.bytes).partialAlpha).toBeGreaterThan(500);
  }, 120_000);

  it("freezes processing and prompt style in the plan, respects the prompt language and validates the sheet grid", async () => {
    const base = await importBase();
    const legacy = buildAnimateTextPlan(studio, projectId, textPlan(base.id));
    expect(legacy.plan.params).not.toHaveProperty("processing");
    expect(legacy.plan.params).not.toHaveProperty("promptStyle");
    expect(legacy.plan.prompt.compiled).toContain("Contorno escuro de 1 px");
    expect(legacy.plan.prompt.compiled.startsWith("Folha de animação em pixel art")).toBe(true);

    const hd = buildAnimateTextPlan(studio, projectId, textPlan(base.id, { language: "en", processing: { mode: "native_detail" }, promptStyle: { preset: "hd_jrpg" } }));
    expect(hd.plan.params).toMatchObject({ processing: { mode: "native_detail" }, promptStyle: { preset: "hd_jrpg", outline: "match_reference", detail: "high", stylePreservation: "strict" } });
    expect(hd.digest).not.toBe(legacy.digest);
    const text = hd.plan.prompt.compiled;
    expect(text.startsWith("High-detail JRPG battle sprite animation sheet with 6 frames")).toBe(true);
    expect(text).not.toMatch(/Dark outline of \d px/);
    expect(text).toContain("Outline exactly as drawn in image 1");
    expect(text).toContain("256×224 px");
    expect(text).toContain("lighting and shadows as in image 1");

    const custom = buildAnimateTextPlan(studio, projectId, textPlan(base.id, { promptStyle: { preset: "pixel_art", outline: { dark: 2 }, lighting: "NE", palette: "unrestricted", detail: "low", shading: "flat", perspective: "side", stylePreservation: "strict" } }));
    const pt = custom.plan.prompt.compiled;
    expect(custom.plan.prompt.language).toBe("pt-BR");
    for (const phrase of ["Contorno escuro de 2 px e luz vinda de NE na tela", "Pouco detalhe", "Cores chapadas", "Vista de perfil", "A fidelidade à imagem 1", "As cores não são restritas"]) expect(pt).toContain(phrase);
    const other = buildAnimateTextPlan(studio, projectId, textPlan(base.id, { language: "en", promptStyle: { preset: "pixel_art", detail: "medium", shading: "simple", perspective: "three_quarter", palette: "match_reference", outline: "none", lighting: "project" } }));
    for (const phrase of ["No outline around the figure, light coming from the NW", "Moderate detail.", "Simple two-tone shading.", "Three-quarter view.", "Use only the colours already present"]) expect(other.plan.prompt.compiled).toContain(phrase);
    const shaded = buildAnimateTextPlan(studio, projectId, textPlan(base.id, { promptStyle: { preset: "hd_jrpg", detail: "medium", shading: "simple", perspective: "three_quarter", palette: "unrestricted" } }));
    expect(shaded.plan.prompt.compiled).toContain("Detalhe moderado.");

    const strip = buildAnimateTextPlan(studio, projectId, textPlan(base.id, { sheetGrid: { columns: 6, rows: 1 } }));
    expect(strip.plan.params).toMatchObject({ sheet: { columns: 6, rows: 1, cell: CELL } });
    expect(() => buildAnimateTextPlan(studio, projectId, textPlan(base.id, { sheetGrid: { columns: 2, rows: 2 } }))).toThrow(/não comporta 6 quadros/);
    expect(() => buildAnimateTextPlan(studio, projectId, textPlan(base.id, { processing: { mode: "native_detail", paletteColors: 8 } }))).toThrow();
    studio.config.rasterLimits = { ...studio.config.rasterLimits, maxWidth: 1000 };
    expect(() => buildAnimateTextPlan(studio, projectId, textPlan(base.id, { sheetGrid: { columns: 6, rows: 1 } }))).toThrow(/excede os limites de raster/);
  });

  it("generates in native detail before submission and refuses clips that cannot be reprocessed", async () => {
    const base = await importBase();
    const clip = await generate(base.id, { processing: { mode: "native_detail" } });
    expect(clip.technicalReport).toMatchObject({ processing: { mode: "native_detail" } });
    expect((await frameStats(clip, "f01")).partialAlpha).toBeGreaterThan(350);
    expect(inspectClip(studio, projectId, clip.id).history[0]!.mode).toBe("native_detail");

    // Imported clips have no provider sheet: reprocessing reports the limitation instead of regenerating.
    const imported = listRevisions(studio.db, projectId, listAssets(studio.db, projectId).find((a) => a.kind === "clip" && a.name !== clip.assetId && listRevisions(studio.db, projectId, a.id)[0]!.origin === "import")!.id)[0]!;
    await expect(reprocessClip(studio, projectId, { clipRevisionId: imported.id, processing: { mode: "native_detail" } })).rejects.toMatchObject({ code: "validation_failed", details: { reason: "raw_missing" } });
    expect(inspectClip(studio, projectId, imported.id).reprocessable).toMatchObject({ ok: false });
    await expect(reprocessClip(studio, projectId, { clipRevisionId: clip.id, processing: { mode: "native_detail", frameOffsets: [{ frameId: "nope", offset: [1, 1] }] } })).rejects.toMatchObject({ code: "validation_failed" });
    expect(providerCalls).toBe(1);
  }, 60_000);
});
