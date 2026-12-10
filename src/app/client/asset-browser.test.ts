import { describe, expect, it } from "vitest";
import type { AssetView, RevisionFileView, RevisionView } from "@/server/catalog/catalog";
import { browseAssets, characterOf, displayRevision, previewArtwork, thumbnailFileId, type AssetEntry } from "./asset-browser";

let seq = 0;
function file(role: string, idx = 0, mime = "image/png"): RevisionFileView {
  return { id: `f${++seq}`, role, idx, fileKey: `${role}-${idx}`, sha256: "0".repeat(64), mime, bytes: 1, metadata: {} };
}
function revision(number: number, files: RevisionFileView[], status: RevisionView["status"] = "candidate"): RevisionView {
  return {
    id: `r${++seq}`, assetId: "a", projectId: "p", number, status, predecessorId: null, styleRevisionId: null, payload: {},
    payloadDigest: "d", origin: "generation", jobAttemptId: null, technicalReport: null, createdAt: "2026-01-01T00:00:00Z", files,
  };
}
function entry(name: string, family: AssetView["family"], kind: string, revisions: RevisionView[], options: { approved?: number; archived?: boolean; updatedAt?: string } = {}): AssetEntry {
  const approved = options.approved === undefined ? null : revisions.find((r) => r.number === options.approved)!.id;
  return {
    asset: {
      id: `asset-${++seq}`, projectId: "p", family, kind, name, approvedRevisionId: approved,
      archivedAt: options.archived ? "2026-01-02T00:00:00Z" : null, createdAt: "2026-01-01T00:00:00Z", updatedAt: options.updatedAt ?? "2026-01-01T00:00:00Z",
    },
    revisions,
  };
}

describe("thumbnails", () => {
  it("shows the approved revision, else the newest one", () => {
    const r1 = revision(1, [file("view")], "approved");
    const r2 = revision(2, [file("view")]);
    expect(displayRevision(entry("Kai", "character", "base", [r1, r2], { approved: 1 }))).toBe(r1);
    expect(displayRevision(entry("Kai", "character", "base", [r1, r2]))).toBe(r2);
    expect(displayRevision(entry("Kai", "character", "base", []))).toBeNull();
  });

  it("prefers the view, then the first frame, and never picks metadata", () => {
    const view = file("view");
    expect(thumbnailFileId(revision(1, [file("source_sheet"), file("frame", 1), view]))).toBe(view.id);
    const first = file("frame", 0);
    expect(thumbnailFileId(revision(1, [file("frame", 2), first, file("raw")]))).toBe(first.id);
    expect(thumbnailFileId(revision(1, [file("source_metadata", 0, "application/json")]))).toBeNull();
    const odd = file("unknown_role");
    expect(thumbnailFileId(revision(1, [file("source_metadata", 0, "application/json"), odd]))).toBe(odd.id);
    expect(thumbnailFileId(null)).toBeNull();
  });
});

describe("browseAssets", () => {
  const kaiBase = entry("Kai Warrior", "character", "base", [revision(1, [file("view")], "approved")], { approved: 1 });
  const kaiIdle = entry("Kai Warrior · idle", "character", "clip", [revision(1, [file("frame")])]);
  const kaiAttack = entry("Kai Warrior · attack", "character", "clip", [revision(1, [file("frame")], "approved")], { approved: 1 });
  const rowan = entry("Rowan", "character", "base", [revision(1, [file("view")])]);
  const potion = entry("Potion", "item", "icon", [revision(1, [file("image")])]);
  const archived = entry("Old Kai · walk", "character", "clip", [revision(1, [file("frame")])], { archived: true });
  const all = [potion, kaiIdle, rowan, kaiAttack, archived, kaiBase];

  it("groups by character, base first, then clips by name, with other assets last", () => {
    const groups = browseAssets(all);
    expect(groups.map((g) => g.character)).toEqual(["Kai Warrior", "Rowan", null]);
    expect(groups[0]!.items.map((i) => [i.label, i.kind, i.approved])).toEqual([
      ["Kai Warrior", "base", true],
      ["attack", "clip", true],
      ["idle", "clip", false],
    ]);
    expect(groups[2]!.items.map((i) => i.name)).toEqual(["Potion"]);
    expect(groups[0]!.items[2]!.status).toBe("candidate");
  });

  it("filters by kind and searches names case-insensitively, skipping archived assets", () => {
    expect(browseAssets(all, { filter: "characters" }).flatMap((g) => g.items.map((i) => i.name))).toEqual(["Kai Warrior", "Rowan"]);
    expect(browseAssets(all, { filter: "clips" }).flatMap((g) => g.items.map((i) => i.label))).toEqual(["attack", "idle"]);
    expect(browseAssets(all, { filter: "other" }).flatMap((g) => g.items.map((i) => i.name))).toEqual(["Potion"]);
    expect(browseAssets(all, { query: "  IDLE " }).flatMap((g) => g.items.map((i) => i.name))).toEqual(["Kai Warrior · idle"]);
    expect(browseAssets(all, { query: "icon" }).flatMap((g) => g.items.map((i) => i.name))).toEqual(["Potion"]);
    expect(browseAssets(all, { query: "walk" })).toEqual([]);
  });

  it("names the character from the prefix and leaves non-characters ungrouped", () => {
    expect(characterOf(kaiIdle)).toBe("Kai Warrior");
    expect(characterOf(potion)).toBeNull();
  });
});

describe("previewArtwork", () => {
  it("shows approved bases and items before clips, newest first, up to the limit", () => {
    const older = entry("Old", "character", "base", [revision(1, [file("view")], "approved")], { approved: 1, updatedAt: "2026-01-01T00:00:00Z" });
    const newer = entry("New", "character", "base", [revision(1, [file("view")], "approved")], { approved: 1, updatedAt: "2026-03-01T00:00:00Z" });
    const clip = entry("New · idle", "character", "clip", [revision(1, [file("frame")], "approved")], { approved: 1, updatedAt: "2026-04-01T00:00:00Z" });
    const pending = entry("Draft", "item", "icon", [revision(1, [file("image")])]);
    const noImage = entry("Data", "item", "icon", [revision(1, [file("source_metadata", 0, "application/json")], "approved")], { approved: 1 });
    expect(previewArtwork([clip, older, pending, newer, noImage]).map((a) => a.name)).toEqual(["New", "Old", "New · idle"]);
    expect(previewArtwork([clip, older, newer], 2).map((a) => a.name)).toEqual(["New", "Old"]);
  });
});
