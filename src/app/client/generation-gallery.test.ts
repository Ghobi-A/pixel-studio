import { describe, expect, it } from "vitest";
import type { AssetView, RevisionView } from "@/server/catalog/catalog";
import { filterGallery, galleryItems, groupByCharacter, jobOutputs, promptForRevision, splitClipName } from "./generation-gallery";

function asset(id: string, name: string, approvedRevisionId: string | null): AssetView {
  return { id, name, approvedRevisionId } as AssetView;
}

function rev(id: string, assetId: string, number: number, status: RevisionView["status"], createdAt: string, report: unknown = null, predecessorId: string | null = null): RevisionView {
  return { id, assetId, number, status, createdAt, technicalReport: report, predecessorId, payload: { frames: [{}, {}, {}] }, files: [] } as unknown as RevisionView;
}

const warriorR1 = rev("r1", "a1", 1, "rejected", "2026-12-10T19:42:42Z", { operation: "animate_text", warnings: [{ en: "w" }] });
const warriorR2 = rev("r2", "a1", 2, "approved", "2026-12-10T20:18:15Z", { operation: "reprocess_animation", generationJobId: "job1", sourceRevisionId: "r1" }, "r1");
const mageR1 = rev("m1", "a2", 1, "candidate", "2026-12-10T20:00:00Z");
const clips = [
  { asset: asset("a1", "Kai Warrior · flaming sword · E", "r2"), revisions: [warriorR1, warriorR2] },
  { asset: asset("a2", "Kai Mage · idle", null), revisions: [mageR1] },
];
const job = { id: "job1", state: "succeeded", request: { plan: { prompt: { brief: "Flaming sword", compiled: "Folha…" } } }, result: { assetId: "a1", revisionIds: ["r1"] } };

describe("generation gallery", () => {
  it("lists every revision newest first with character, status and frame count", () => {
    const items = galleryItems(clips);
    expect(items.map((i) => i.revisionId)).toEqual(["r2", "m1", "r1"]);
    expect(items[0]).toMatchObject({ character: "Kai Warrior", action: "flaming sword · E", number: 2, status: "approved", approved: true, frameCount: 3, operation: "reprocess_animation" });
    expect(items[2]).toMatchObject({ approved: false, warningCount: 1 });
  });

  it("groups by character with the most recent group first", () => {
    const groups = groupByCharacter(galleryItems(clips));
    expect(groups.map((g) => [g.character, g.items.map((i) => i.revisionId)])).toEqual([
      ["Kai Warrior", ["r2", "r1"]],
      ["Kai Mage", ["m1"]],
    ]);
    expect(splitClipName("Solo")).toEqual({ character: "Solo", action: "" });
    // Base names may contain the separator: the longest known character wins.
    expect(splitClipName("kai · idle · frame-0 · attack · E", ["kai", "kai · idle · frame-0"])).toEqual({ character: "kai · idle · frame-0", action: "attack · E" });
    expect(galleryItems(clips, ["Kai Warrior · flaming sword"])[0]).toMatchObject({ character: "Kai Warrior · flaming sword", action: "E" });
  });

  it("filters by name and revision status", () => {
    const items = galleryItems(clips);
    expect(filterGallery(items, "mage", "all").map((i) => i.revisionId)).toEqual(["m1"]);
    expect(filterGallery(items, "", "rejected").map((i) => i.revisionId)).toEqual(["r1"]);
  });

  it("links finished jobs to the revisions they published", () => {
    expect(jobOutputs(job)).toEqual({ assetId: "a1", revisionIds: ["r1"] });
    expect(jobOutputs({ ...job, state: "running" })).toBeNull();
    expect(jobOutputs({ ...job, result: { assetId: "a1", revisionIds: [] } })).toBeNull();
    expect(jobOutputs({ ...job, result: null })).toBeNull();
  });

  it("finds the original prompt for generated and locally reprocessed revisions", () => {
    const revisions = [warriorR1, warriorR2];
    expect(promptForRevision(warriorR1, revisions, [job])).toEqual({ jobId: "job1", brief: "Flaming sword", compiled: "Folha…" });
    // r2 is a local reprocess: no job of its own, but it records the generation job.
    expect(promptForRevision(warriorR2, revisions, [job])?.brief).toBe("Flaming sword");
    // Without the job id, the source revision chain still leads to it.
    const r3 = rev("r3", "a1", 3, "candidate", "2026-12-10T21:00:00Z", { operation: "retime" }, "r2");
    expect(promptForRevision(r3, [...revisions, r3], [{ ...job, id: "other" }])?.jobId).toBe("other");
    expect(promptForRevision(mageR1, [mageR1], [job])).toBeNull();
    expect(promptForRevision(warriorR1, revisions, [{ ...job, request: null }])).toEqual({ jobId: "job1", brief: null, compiled: null });
  });
});
