import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createImage, encodePng, getPixel, type RgbaImage, setPixel } from "@/lib/media/png";
import { createProject, getRevision, listAssets, listRevisions, type RevisionView } from "../catalog/catalog";
import { repositoryImport } from "../library/repository-import";
import { saveProfile } from "../providers/profiles";
import { makeTestStudio, type TestStudio } from "../testing";
import { runAnimation } from "./service";

/**
 * Test fixture: a Crestbound-style 256×224 character ("kai warrior") imported
 * from a local repository folder, and an offline fake image provider
 * (OpenRouter shape) that returns a 3×2 provider sheet of six figures, the
 * third one jumping. Deterministic; no network, no credits.
 */

export const CELL: [number, number] = [256, 224];
export const ANCHOR: [number, number] = [123.5, 216];

export function figure(img: RgbaImage, fx: number, ground: number, height: number, width: number) {
  const top = ground - height;
  for (let y = top; y < ground; y++) {
    for (let x = fx - width / 2; x < fx + width / 2; x++) {
      const t = (y - top) / height;
      const u = (x - (fx - width / 2)) / width;
      setPixel(img, x, y, [Math.round(60 + 150 * t), Math.round(40 + 120 * u), Math.round(150 - 80 * t), 252]);
    }
  }
}

/** Provider sheet: 3×2 cells at 2× the clip cell; figures drift right 30 px per frame and frame 3 jumps 24 px. */
export function providerSheet(): Uint8Array {
  const [cw, ch] = [CELL[0] * 2, CELL[1] * 2];
  const img = createImage(cw * 3, ch * 2);
  for (let i = 0; i < 6; i++) {
    const [c, r] = [i % 3, Math.floor(i / 3)];
    figure(img, c * cw + 200 + i * 30, (r + 1) * ch - 20 - (i === 2 ? 24 : 0), 300, 80);
  }
  return encodePng(img);
}

export interface HdFixture {
  studio: TestStudio;
  projectId: string;
  base: RevisionView;
  providerCalls: () => number;
  generate: (extra?: Record<string, unknown>) => Promise<RevisionView>;
  close: () => Promise<void>;
}

export async function hdFixture(): Promise<HdFixture> {
  let calls = 0;
  const sheet = providerSheet();
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) void _;
    calls++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: Buffer.from(sheet).toString("base64") }], usage: { cost: 0.01 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.TEST_PROVIDER_KEY = "test-key";
  const studio = makeTestStudio();
  const projectId = createProject(studio.db, studio.clock, { name: "Crestbound battlers" }).id;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-hd-fixture-")));
  await mkdir(path.join(root, "cast"), { recursive: true });
  const frame = createImage(...CELL);
  figure(frame, 124, ANCHOR[1], 150, 40);
  const strip = createImage(CELL[0] * 2, CELL[1]);
  for (let x = 0; x < 2; x++) for (let y = 0; y < CELL[1]; y++) for (let fx = 0; fx < CELL[0]; fx++) setPixel(strip, x * CELL[0] + fx, y, getPixel(frame, fx, y));
  await writeFile(path.join(root, "cast", "kai_warrior.png"), encodePng(strip));
  await writeFile(path.join(root, "cast", "kai_warrior.json"), JSON.stringify({ frame_width: CELL[0], frame_height: CELL[1], columns: 2, frame_count: 2, anchor: ANCHOR, native_facing: "right", body_height: 148, states: { idle: { start: 0, frame_count: 2, fps: 6, loop: true } } }));
  saveProfile(studio.db, studio.clock, {
    id: "or",
    name: "Fake image route",
    transport: "openrouter_images",
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
    secretRef: "TEST_PROVIDER_KEY",
    model: "openai/gpt-image-1-mini",
    config: { maxReferences: 16, transparent: true, pricePerImageUsd: 0.01 },
  });
  const source = { kind: "directory" as const, location: root, directory: "cast", branch: "" };
  const preview = await repositoryImport(studio, projectId, { action: "preview", source });
  if (!("sheets" in preview) || !preview.sheets) throw new Error("Expected a preview");
  await repositoryImport(studio, projectId, { action: "import", source, sheet: { path: "cast/kai_warrior.png", digest: preview.sheets[0]!.digest! } });
  const idle = listAssets(studio.db, projectId).find((a) => a.kind === "clip")!;
  const saved = await repositoryImport(studio, projectId, { action: "reference", clipRevisionId: listRevisions(studio.db, projectId, idle.id)[0]!.id, frameId: "frame-0" });
  if (!("revisionId" in saved)) throw new Error("Expected a reference");
  const base = getRevision(studio.db, projectId, saved.revisionId);

  const generate = async (extra: Record<string, unknown> = {}) => {
    const run = runAnimation(studio, projectId, {
      plan: { operation: "animate_text", providerProfileId: "or", baseRevisionId: base.id, direction: "E", actionText: "flaming sword attack", durationsMs: [80, 80, 80, 80, 80, 80], playback: "once", ...extra },
    });
    while (await studio.runner().runOnce()) {
      /* drain */
    }
    const job = studio.queue.get(run.job.id)!;
    if (job.state !== "succeeded") throw new Error(`Generation ${job.state}: ${job.error_json}`);
    return getRevision(studio.db, projectId, (JSON.parse(job.result_json!) as { revisionIds: string[] }).revisionIds[0]!);
  };

  return {
    studio,
    projectId,
    base,
    providerCalls: () => calls,
    generate,
    close: async () => {
      studio.cleanup();
      await rm(root, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
