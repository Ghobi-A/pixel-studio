"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { RevisionView } from "@/server/catalog/catalog";
import { type ClipEntry, filterGallery, galleryItems, type GalleryItem, groupByCharacter } from "@/app/client/generation-gallery";
import { useLocale, useMessages } from "@/i18n/client";
import { commonMessages, labelOf } from "@/i18n/messages/common";
import { viewerMessages } from "@/i18n/messages/viewer";
import { drawLayers, useImages } from "./artwork-viewer";
import { clipFrameLayers } from "./shared";

/**
 * Generation gallery: every generated clip revision as a large thumbnail,
 * newest first or grouped by character, with date and revision status.
 * Clicking a card opens the artwork viewer.
 */

function Thumb({ projectId, revision }: { projectId: string; revision: RevisionView }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const layers = useMemo(() => clipFrameLayers(projectId, revision)[0] ?? [], [projectId, revision]);
  const images = useImages(layers.map((l) => l.src));
  const size = (revision.payload as { logicalSize: [number, number] }).logicalSize;
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    c.width = size[0];
    c.height = size[1];
    const ctx = c.getContext("2d")!;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, c.width, c.height);
    drawLayers(ctx, layers, images);
  }, [layers, images, size]);
  return <canvas ref={ref} className="gallery-thumb" aria-hidden="true" />;
}

export function GenerationGallery({ projectId, clips, characters, onOpen }: { projectId: string; clips: ClipEntry[]; characters: string[]; onOpen: (assetId: string, revisionId: string) => void }) {
  const g = useMessages(viewerMessages).gallery;
  const c = useMessages(commonMessages);
  const locale = useLocale();
  const [grouped, setGrouped] = useState(false);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"all" | RevisionView["status"]>("all");
  const all = useMemo(() => galleryItems(clips, characters), [clips, characters]);
  const items = useMemo(() => filterGallery(all, query, status), [all, query, status]);
  const groups = useMemo(() => (grouped ? groupByCharacter(items) : [{ character: "", items }]), [grouped, items]);
  const revisions = useMemo(() => new Map(clips.flatMap((e) => e.revisions.map((r) => [r.id, r] as const))), [clips]);
  const characterCount = new Set(all.map((i) => i.character)).size;

  const card = (item: GalleryItem) => (
    <li key={item.revisionId}>
      <button type="button" className="gallery-card" onClick={() => onOpen(item.assetId, item.revisionId)} aria-label={g.open(item.assetName, item.number)}>
        <span className="gallery-art viewer-bg-checker">
          <Thumb projectId={projectId} revision={revisions.get(item.revisionId)!} />
        </span>
        <span className="gallery-meta">
          <strong className="gallery-name">{grouped ? item.action || item.assetName : item.assetName}</strong>
          <span className="gallery-line">
            r{item.number} <span className={`badge state-${item.status}`}>{labelOf(c.revisionStatus, item.status)}</span>
            {item.approved ? <span className="badge state-approved">{c.revisionStatus.active}</span> : null}
          </span>
          <span className="gallery-line muted">
            <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</time> · {g.frames(item.frameCount)}
            {item.warningCount > 0 && <span className="error"> · {g.warnings(item.warningCount)}</span>}
          </span>
        </span>
      </button>
    </li>
  );

  return (
    <section className="gallery" aria-label={g.heading}>
      <header className="gallery-head">
        <h2>{g.heading}</h2>
        <span className="muted small">{g.summary(all.length, characterCount)}</span>
        <div className="row small gallery-controls">
          <div role="group" className="segmented">
            <button type="button" className="secondary" aria-pressed={!grouped} onClick={() => setGrouped(false)}>{g.recent}</button>
            <button type="button" className="secondary" aria-pressed={grouped} onClick={() => setGrouped(true)}>{g.byCharacter}</button>
          </div>
          <input type="search" placeholder={g.search} aria-label={g.search} value={query} onChange={(e) => setQuery(e.target.value)} />
          <label>
            {g.status}
            <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
              <option value="all">{g.all}</option>
              {(["candidate", "approved", "rejected"] as const).map((s) => (
                <option key={s} value={s}>{labelOf(c.revisionStatus, s)}</option>
              ))}
            </select>
          </label>
        </div>
      </header>
      {all.length === 0 ? (
        <p className="empty-state small">{g.none}</p>
      ) : items.length === 0 ? (
        <p className="muted small">{g.noMatch}</p>
      ) : (
        groups.map((group) => (
          <div key={group.character || "recent"} className="gallery-group">
            {grouped && <h3>{group.character}</h3>}
            <ul className="gallery-grid">{group.items.map(card)}</ul>
          </div>
        ))
      )}
    </section>
  );
}
