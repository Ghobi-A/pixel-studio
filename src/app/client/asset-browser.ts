import type { AssetView, RevisionView } from "@/server/catalog/catalog";

/** One asset with its revisions, as `/projects/:id/assets?view=workspace` returns it. */
export interface AssetEntry {
  asset: AssetView;
  revisions: RevisionView[];
}

export type AssetFilter = "all" | "characters" | "clips" | "other";

export interface BrowserItem {
  id: string;
  name: string;
  /** Name without the character prefix, e.g. "idle" for "Kai · idle". */
  label: string;
  family: string;
  kind: string;
  approved: boolean;
  status: RevisionView["status"] | null;
  thumbFileId: string | null;
}

export interface BrowserGroup {
  /** Character name for character assets, `null` for the "other assets" bucket. */
  character: string | null;
  items: BrowserItem[];
}

/** Image roles in the order that best represents an asset at thumbnail size. */
const THUMB_ROLES = ["view", "normalized", "image", "icon", "frame", "tile", "strip", "source_sheet", "sheet", "raw"];

/** The approved revision, else the newest one: the version a person would expect to see. */
export function displayRevision(entry: AssetEntry): RevisionView | null {
  const approved = entry.revisions.find((r) => r.id === entry.asset.approvedRevisionId);
  if (approved) return approved;
  return entry.revisions.reduce<RevisionView | null>((best, r) => (!best || r.number > best.number ? r : best), null);
}

export function thumbnailFileId(revision: RevisionView | null): string | null {
  if (!revision) return null;
  const images = revision.files.filter((f) => f.mime.startsWith("image/"));
  for (const role of THUMB_ROLES) {
    const file = images.filter((f) => f.role === role).sort((a, b) => a.idx - b.idx)[0];
    if (file) return file.id;
  }
  return images[0]?.id ?? null;
}

/** Character assets are named "<character>" (base) or "<character> · <clip>"; the prefix groups them. */
export function characterOf(entry: AssetEntry): string | null {
  if (entry.asset.family !== "character") return null;
  const [head] = entry.asset.name.split(" · ");
  return head!.trim() || entry.asset.name;
}

export function matchesFilter(entry: AssetEntry, filter: AssetFilter): boolean {
  if (filter === "all") return true;
  if (filter === "characters") return entry.asset.family === "character" && entry.asset.kind !== "clip";
  if (filter === "clips") return entry.asset.kind === "clip";
  return entry.asset.family !== "character";
}

/** Groups visible assets by character (bases first, then clips, alphabetically) and puts everything else last. */
export function browseAssets(entries: AssetEntry[], { query = "", filter = "all" }: { query?: string; filter?: AssetFilter } = {}): BrowserGroup[] {
  const needle = query.trim().toLocaleLowerCase();
  const groups = new Map<string | null, BrowserItem[]>();
  for (const entry of entries) {
    if (entry.asset.archivedAt) continue;
    if (!matchesFilter(entry, filter)) continue;
    const character = characterOf(entry);
    if (needle && !entry.asset.name.toLocaleLowerCase().includes(needle) && !entry.asset.kind.toLocaleLowerCase().includes(needle)) continue;
    const revision = displayRevision(entry);
    const label = character && entry.asset.name !== character ? entry.asset.name.slice(entry.asset.name.indexOf(" · ") + 3) : entry.asset.name;
    const item: BrowserItem = {
      id: entry.asset.id,
      name: entry.asset.name,
      label,
      family: entry.asset.family,
      kind: entry.asset.kind,
      approved: Boolean(entry.asset.approvedRevisionId),
      status: revision?.status ?? null,
      thumbFileId: thumbnailFileId(revision),
    };
    groups.set(character, [...(groups.get(character) ?? []), item]);
  }
  const rank = (i: BrowserItem) => (i.kind === "base" ? 0 : 1);
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([character, items]) => ({ character, items: items.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label)) }));
}

/** Up to `limit` approved artworks for a project card: bases and items before clips. */
export function previewArtwork(entries: AssetEntry[], limit = 4): { id: string; name: string; fileId: string }[] {
  const order = (e: AssetEntry) => (e.asset.kind === "base" || e.asset.family === "item" ? 0 : e.asset.kind === "clip" ? 2 : 1);
  return entries
    .filter((e) => !e.asset.archivedAt && e.asset.approvedRevisionId)
    .sort((a, b) => order(a) - order(b) || b.asset.updatedAt.localeCompare(a.asset.updatedAt))
    .flatMap((e) => {
      const fileId = thumbnailFileId(displayRevision(e));
      return fileId ? [{ id: e.asset.id, name: e.asset.name, fileId }] : [];
    })
    .slice(0, limit);
}
