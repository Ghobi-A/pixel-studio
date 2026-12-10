import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createImage, encodePng, fillRect, getPixel } from "@/lib/media/png";
import { readZip, writeZip } from "@/lib/zip";
import { retimeClipRevision, runAnimation } from "../animation/service";
import { createProject, getRevision, listAssets, listRevisions, reviewRevision } from "../catalog/catalog";
import { decodePng } from "../equipment/png";
import { importPortablePackage } from "../export/import";
import { buildPortablePackage } from "../export/package";
import { godotTarget } from "../export/targets/godot";
import { makeTestStudio, type TestStudio } from "../testing";
import { repositoryImport } from "./repository-import";
import { localDirectory, localRepository } from "./repository-source";

let root: string;
let studio: TestStudio;
let projectId: string;
const cast = "game/cast";
const png = `${cast}/kai_mage.png`;
const json = `${cast}/kai_mage.json`;
const metadata = {
  frame_width: 144, frame_height: 96, columns: 2, frame_count: 2,
  anchor: [70.2, 96], native_facing: "left", body_height: 64,
  states: { idle: { start: 0, frame_count: 1, fps: 7, loop: true },
    attack: { start: 0, frame_count: 2, fps: 12, loop: false, contact_frame: 1 } },
};

function source() {
  return { kind: "directory" as const, location: root, directory: cast, branch: "" };
}

async function preview() {
  const result = await repositoryImport(studio, projectId, { action: "preview", source: source() });
  if (!("sheets" in result) || !result.sheets) throw new Error("Expected a preview");
  return { ...result, sheets: result.sheets };
}

function imported(digest: string) {
  return repositoryImport(studio, projectId, { action: "import", source: source(), sheet: { path: png, digest } });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-repo-test-")));
  studio = makeTestStudio();
  projectId = createProject(studio.db, studio.clock, { name: "Crestbound fixture" }).id;
  await mkdir(path.join(root, cast), { recursive: true });
  const img = createImage(288, 96);
  fillRect(img, 0, 0, 144, 96, [11, 34, 56, 0]);
  fillRect(img, 144, 0, 144, 96, [67, 89, 103, 127]);
  await writeFile(path.join(root, png), encodePng(img));
  await writeFile(path.join(root, json), JSON.stringify(metadata));
});

afterEach(async () => {
  studio.cleanup();
  await rm(root, { recursive: true, force: true });
});

test("previews, slices and records imported revisions without changing the source", async () => {
  const initial = await preview();
  expect(initial.sheets).toEqual([expect.objectContaining({ path: png, grid: [144, 96], size: [288, 96], status: "new" })]);
  const digest = initial.sheets[0]!.digest!;
  expect(await imported(digest)).toMatchObject({ status: "imported" });
  expect(await imported(digest)).toEqual({ status: "unchanged" });
  const assets = listAssets(studio.db, projectId);
  expect(assets).toHaveLength(3);
  const attack = listRevisions(studio.db, projectId, assets.find((asset) => asset.name.endsWith("attack"))!.id)[0]!;
  expect(attack).toMatchObject({ status: "approved", payload: { direction: "W", playback: "once", pivot: [70, 96],
    frames: [{ durationMs: 83 }, { durationMs: 84 }] }, technicalReport: { repositoryImport: { metadata } } });
  for (const [index, rgba] of [[11, 34, 56, 0], [67, 89, 103, 127]].entries()) {
    const bytes = await studio.blobs.read(attack.files[index]!.sha256);
    const image = decodePng(bytes);
    expect([image.width, image.height]).toEqual([144, 96]);
    expect(getPixel(image, 143, 95)).toEqual(rgba);
  }
  const saved = await repositoryImport(studio, projectId, { action: "reference", clipRevisionId: attack.id, frameId: "frame-1" });
  if (!("revisionId" in saved)) throw new Error("Expected a frame reference");
  const reference = getRevision(studio.db, projectId, saved.revisionId);
  expect(reference).toMatchObject({ status: "approved", payload: { logicalSize: [144, 96], views: [{ direction: "W" }] } });
  expect(reference.files[0]!.sha256).toBe(attack.files[1]!.sha256);
  const pkg = await buildPortablePackage(studio.db, studio.blobs, projectId, [attack.id]);
  const native = await godotTarget.build({
    manifest: pkg.manifest, sourceFiles: pkg.files, selected: new Set([attack.id]), projectName: "Fixture",
    workDir: root, python: studio.config.python, timeoutMs: 10_000, signal: new AbortController().signal,
  });
  const scene = native.find((file) => file.path.endsWith(`-${attack.id}.tscn`))!;
  const sceneText = new TextDecoder().decode(scene.bytes);
  expect(sceneText).toContain("length = 0.16666666666666666");
  expect(sceneText).toContain("metadata/pivot = Vector2(70.2, 96)");
  expect(sceneText).toContain("metadata/crestbound_contact_frame = 1");
  const other = createProject(studio.db, studio.clock, { name: "Round trip" });
  const result = await importPortablePackage(studio, other.id, readZip(writeZip([...pkg.files, ...native])), { approve: true });
  const reopened = listRevisions(studio.db, other.id, result.assetIds[0]!)[0]!;
  expect(reopened.technicalReport).toMatchObject({ repositoryImport: { metadata } });
  expect(new TextDecoder().decode(await studio.blobs.read(reopened.files.find((file) => file.fileKey === "source-metadata")!.sha256))).toBe(JSON.stringify(metadata));
  const retimed = retimeClipRevision(studio, other.id, { clipRevisionId: reopened.id, durationsMs: [140, 160] }).revision;
  reviewRevision(studio.db, studio.clock, { projectId: other.id, assetId: retimed.assetId, revisionId: retimed.id, decision: "approve", reason: null, expectedActiveRevisionId: reopened.id });
  const retimedPackage = await buildPortablePackage(studio.db, studio.blobs, other.id, [retimed.id]);
  const retimedNative = await godotTarget.build({
    manifest: retimedPackage.manifest, sourceFiles: retimedPackage.files, selected: new Set([retimed.id]), projectName: "Round trip",
    workDir: root, python: studio.config.python, timeoutMs: 10_000, signal: new AbortController().signal,
  });
  expect(new TextDecoder().decode(retimedNative.find((file) => file.path.endsWith(`-${retimed.id}.tscn`))!.bytes)).toContain("length = 0.3");
  const generated = runAnimation(studio, projectId, { plan: {
    operation: "animate_text", providerProfileId: "simulated", baseRevisionId: reference.id, direction: "W",
    actionText: "look over shoulder", durationsMs: [100, 100, 100, 100], playback: "loop",
  } });
  await studio.runner().runOnce();
  const job = studio.queue.get(generated.job.id)!;
  expect([job.state, job.error_json]).toEqual(["succeeded", null]);
  const generatedClip = getRevision(studio.db, projectId, JSON.parse(job.result_json!).revisionIds[0]);
  reviewRevision(studio.db, studio.clock, { projectId, assetId: generatedClip.assetId, revisionId: generatedClip.id, decision: "approve", reason: null, expectedActiveRevisionId: null });
  const generatedPackage = await buildPortablePackage(studio.db, studio.blobs, projectId, [generatedClip.id]);
  const generatedNative = await godotTarget.build({
    manifest: generatedPackage.manifest, sourceFiles: generatedPackage.files, selected: new Set([generatedClip.id]), projectName: "Fixture",
    repositoryDerivedClips: generatedPackage.repositoryDerivedClips,
    workDir: root, python: studio.config.python, timeoutMs: 10_000, signal: new AbortController().signal,
  });
  const dropIn = generatedNative.filter((file) => file.path.startsWith("godot/crestbound-drop-in/"));
  expect(dropIn).toHaveLength(2);
  const packed = decodePng(dropIn.find((file) => file.path.endsWith(".png"))!.bytes);
  expect([packed.width, packed.height]).toEqual([576, 96]);
  const dropInJson = JSON.parse(new TextDecoder().decode(dropIn.find((file) => file.path.endsWith(".json"))!.bytes));
  // The imported base's fractional anchor (70.2) survives into the drop-in sheet and the clip scene.
  expect(dropInJson).toMatchObject({ frame_count: 4, native_facing: "left", anchor: [70.2, 96] });
  expect(new TextDecoder().decode(generatedNative.find((file) => file.path.endsWith(`-${generatedClip.id}.tscn`))!.bytes)).toContain("metadata/pivot = Vector2(70.2, 96)");
  expect(Object.values(dropInJson.states)).toEqual([{ start: 0, count: 4, fps: 10, loop: true }]);
  await writeFile(path.join(root, json), JSON.stringify({ ...metadata, body_height: 65 }));
  await expect(imported(digest)).rejects.toMatchObject({ code: "validation_failed" });
  const modified = (await preview()).sheets[0]!;
  expect(modified.status).toBe("modified");
  expect(await imported(modified.digest!)).toMatchObject({ status: "updated" });
  expect(listRevisions(studio.db, projectId, attack.assetId).map((revision) => revision.status)).toEqual(["candidate", "approved"]);
  await rm(path.join(root, png));
  expect(await preview()).toMatchObject({ removed: [png] });
  expect(listAssets(studio.db, projectId)).toHaveLength(5);
});

test("rejects traversal and junctions and reports malformed metadata per sheet", async () => {
  await expect(localDirectory(root, "../")).rejects.toMatchObject({ code: "validation_failed" });
  await symlink(path.join(root, cast), path.join(root, "redirect"), process.platform === "win32" ? "junction" : "dir");
  await expect(localDirectory(root, "redirect")).rejects.toMatchObject({ code: "validation_failed" });
  expect((await localDirectory(root, "")).files).toEqual([json, png]);
  await writeFile(path.join(root, json), "{");
  expect((await preview()).sheets).toEqual([expect.objectContaining({ path: png, status: "invalid", message: { en: expect.stringContaining("malformed"), "pt-BR": expect.any(String) } })]);
});

test("Git discovery reads a selected branch as a committed snapshot", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "fixture");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Fixture");
  const commit = git("rev-parse", "HEAD");
  await writeFile(path.join(root, json), "{}");
  const repository = await localRepository(root, cast, "fixture");
  expect(repository).toMatchObject({ commit, branch: "fixture", files: [json, png] });
  expect(JSON.parse((await repository.read(json, 2048)).toString())).toEqual(metadata);
});

test("requires a manual grid for unmatched PNGs and remembers it for refresh", async () => {
  await rm(path.join(root, json));
  expect((await preview()).sheets[0]).toMatchObject({ status: "invalid", metadata: false });
  const manual = { frame_width: 144, frame_height: 96, columns: 2, frame_count: 2, fps: 8, anchor: [72, 92] as [number, number], direction: "E" as const };
  const scanned = await repositoryImport(studio, projectId, { action: "preview", source: source(), sheets: [{ path: png, manual }] });
  if (!("sheets" in scanned) || !scanned.sheets) throw new Error("Expected manual preview");
  expect(scanned.sheets[0]).toMatchObject({ status: "new", grid: [144, 96] });
  await repositoryImport(studio, projectId, { action: "import", source: source(), sheet: { path: png, digest: scanned.sheets[0]!.digest!, manual } });
  expect((await preview()).sheets[0]).toMatchObject({ status: "unchanged", manual });
});
