import type { ClipPayload } from "@/contracts";
import type { AssetView, RevisionView } from "@/server/catalog/catalog";

/**
 * Gallery model for generated animation outputs: one item per clip revision,
 * newest first, grouped by character, plus the links from generation jobs to
 * the revisions they produced (used to open finished jobs directly).
 */

export interface ClipEntry {
  asset: AssetView;
  revisions: RevisionView[];
}

/** The fields of a job the gallery reads (a subset of the API job view). */
export interface JobLike {
  id: string;
  state: string;
  createdAt?: string;
  finishedAt?: string | null;
  request?: unknown;
  result?: unknown;
}

export interface GalleryItem {
  assetId: string;
  revisionId: string;
  assetName: string;
  character: string;
  action: string;
  number: number;
  status: RevisionView["status"];
  approved: boolean;
  createdAt: string;
  frameCount: number;
  operation: string | null;
  warningCount: number;
}

export interface GalleryGroup {
  character: string;
  items: GalleryItem[];
}

/**
 * "Kai Warrior · idle · E" → character "Kai Warrior", action "idle · E". A known
 * character (base) name wins, longest first, since base names may contain "·" too.
 */
export function splitClipName(name: string, characters: string[] = []): { character: string; action: string } {
  const known = characters.filter((c) => name.startsWith(`${c} · `)).sort((a, b) => b.length - a.length)[0];
  if (known) return { character: known, action: name.slice(known.length + 3) };
  const parts = name.split(" · ");
  if (parts.length < 2) return { character: name, action: "" };
  return { character: parts[0]!, action: parts.slice(1).join(" · ") };
}

export function galleryItems(clips: ClipEntry[], characters: string[] = []): GalleryItem[] {
  const items: GalleryItem[] = [];
  for (const { asset, revisions } of clips) {
    const { character, action } = splitClipName(asset.name, characters);
    for (const r of revisions) {
      const report = (r.technicalReport ?? null) as { operation?: string; warnings?: unknown[] } | null;
      items.push({
        assetId: asset.id,
        revisionId: r.id,
        assetName: asset.name,
        character,
        action,
        number: r.number,
        status: r.status,
        approved: asset.approvedRevisionId === r.id,
        createdAt: r.createdAt,
        frameCount: (r.payload as ClipPayload | null)?.frames?.length ?? 0,
        operation: report?.operation ?? null,
        warningCount: report?.warnings?.length ?? 0,
      });
    }
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number);
}

/** Groups by character, the group with the most recent output first; items keep their order. */
export function groupByCharacter(items: GalleryItem[]): GalleryGroup[] {
  const groups = new Map<string, GalleryItem[]>();
  for (const item of items) {
    const list = groups.get(item.character) ?? [];
    list.push(item);
    groups.set(item.character, list);
  }
  return [...groups.entries()].map(([character, list]) => ({ character, items: list }));
}

export function filterGallery(items: GalleryItem[], query: string, status: "all" | RevisionView["status"]): GalleryItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((i) => (status === "all" || i.status === status) && (!q || i.assetName.toLowerCase().includes(q)));
}

/** Asset and revisions a finished job published, or `null` when it has none (yet). */
export function jobOutputs(job: JobLike): { assetId: string; revisionIds: string[] } | null {
  if (job.state !== "succeeded") return null;
  const result = job.result as { assetId?: unknown; revisionIds?: unknown } | null | undefined;
  if (!result || typeof result.assetId !== "string" || !Array.isArray(result.revisionIds)) return null;
  const revisionIds = result.revisionIds.filter((x): x is string => typeof x === "string");
  return revisionIds.length > 0 ? { assetId: result.assetId, revisionIds } : null;
}

export interface GenerationPrompt {
  jobId: string;
  brief: string | null;
  compiled: string | null;
}

/**
 * The prompt behind a revision: the job that produced it, or — for local
 * reprocessing, retiming and restores — the original generation job recorded in
 * its report (following `sourceRevisionId` back through the asset's revisions).
 */
export function promptForRevision(revision: RevisionView, revisions: RevisionView[], jobs: JobLike[]): GenerationPrompt | null {
  const seen = new Set<string>();
  let current: RevisionView | undefined = revision;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const id: string = current.id;
    const report = (current.technicalReport ?? null) as { generationJobId?: string; sourceRevisionId?: string } | null;
    const job = jobs.find((j) => (report?.generationJobId && j.id === report.generationJobId) || (jobOutputs(j)?.revisionIds.includes(id) ?? false));
    if (job) {
      const prompt = (job.request as { plan?: { prompt?: { brief?: unknown; compiled?: unknown } } } | null | undefined)?.plan?.prompt;
      return {
        jobId: job.id,
        brief: typeof prompt?.brief === "string" ? prompt.brief : null,
        compiled: typeof prompt?.compiled === "string" ? prompt.compiled : null,
      };
    }
    const source = report?.sourceRevisionId;
    current = source ? revisions.find((r) => r.id === source) : current.predecessorId ? revisions.find((r) => r.id === current!.predecessorId) : undefined;
  }
  return null;
}
