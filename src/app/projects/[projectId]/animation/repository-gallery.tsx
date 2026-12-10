"use client";

import { useState } from "react";
import { apiFetch } from "@/app/client/api";
import type { ClipPayload } from "@/contracts";
import { useMessages } from "@/i18n/client";
import { repositoryMessages } from "@/i18n/messages/repository";
import { ClipPlayer } from "./clip-player";
import { Tags } from "./library-panel";
import { errorText, mediaUrl, type Overview } from "./shared";

export function RepositoryGallery({ projectId, data, onChanged }: { projectId: string; data: Pick<Overview, "bases" | "clips" | "tags">; onChanged: () => void }) {
  const t = useMessages(repositoryMessages);
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState("");
  const [chosen, setChosen] = useState("");
  const [animation, setAnimation] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const cards = data.bases.flatMap((entry) => {
    const revision = entry.revisions.find((revision) => revision.id === entry.asset.approvedRevisionId);
    const image = revision?.files.find((file) => file.fileKey === "source-sheet");
    return image ? [{ ...entry, image }] : [];
  });
  if (!cards.length) return null;
  const tags = [...new Set(cards.flatMap(({ asset }) => data.tags[asset.id] ?? []))].sort();
  const shown = cards.filter(({ asset }) => {
    const labels = data.tags[asset.id] ?? [];
    return (!tag || labels.includes(tag)) && [asset.name, ...labels].some((text) => text.toLowerCase().includes(query.trim().toLowerCase()));
  });
  const current = shown.find(({ asset }) => asset.id === chosen) ?? shown[0];
  const clips = current ? data.clips.flatMap(({ asset, revisions }) => {
    const revision = revisions.find((revision) => revision.id === asset.approvedRevisionId);
    const report = revision?.technicalReport as { baseAssetId?: string } | null;
    return revision && (report?.baseAssetId === current.asset.id ||
      (revision.files.some((file) => file.fileKey === "source-sheet" && file.sha256 === current.image.sha256) && asset.name.startsWith(`${current.asset.name} · `)))
      ? [{ asset, revision }] : [];
  }) : [];
  const clip = (clips.find(({ asset }) => asset.id === animation) ?? clips[0])?.revision;

  async function reference(frameId: string) {
    if (!clip || busy) return;
    setBusy(true);
    setMessage("");
    try {
      await apiFetch(`/projects/${projectId}/library/repository`, { method: "POST", json: { action: "reference", clipRevisionId: clip.id, frameId } });
      setMessage(t.saved);
      onChanged();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <section>
    <h2>{t.gallery}</h2>
    <div className="row">
      <label>{t.search}<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>{t.filter}<select value={tag} onChange={(event) => setTag(event.target.value)}>
        <option value="">{t.allTags}</option>
        {tags.map((tag) => <option key={tag}>{tag}</option>)}
      </select></label>
    </div>
    {current && <Tags key={current.asset.id} projectId={projectId} assetId={current.asset.id} initial={data.tags[current.asset.id] ?? []} onSaved={onChanged} />}
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(135px, 1fr))", gap: 8 }}>
      {shown.map(({ asset, image }) => <button key={asset.id} type="button" className="secondary" aria-pressed={current?.asset.id === asset.id}
        onClick={() => { setChosen(asset.id); setAnimation(""); setMessage(""); }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="pixel bg-checker" src={mediaUrl(projectId, image.id)} alt="" loading="lazy" style={{ width: "100%", height: 72, objectFit: "contain" }} />
        {asset.name}
      </button>)}
    </div>
    {clip && <>
      <label>{t.animation}<select value={clip.assetId} onChange={(event) => { setAnimation(event.target.value); setMessage(""); }}>
        {clips.map(({ asset, revision }) => <option key={asset.id} value={asset.id}>{(revision.payload as ClipPayload).action}</option>)}
      </select></label>
      <ClipPlayer key={clip.id} projectId={projectId} revision={clip} onSaved={onChanged} onReference={reference} referenceBusy={busy} />
    </>}
    <p role="status">{message}</p>
  </section>;
}
