"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { ProjectView } from "@/server/catalog/catalog";
import { useLocale, useMessages } from "@/i18n/client";
import { studioMessages } from "@/i18n/messages/studio";
import { apiFetch } from "./client/api";
import { previewArtwork, type AssetEntry } from "./client/asset-browser";
import { usePoll } from "./client/use-poll";

export function ProjectList({ templateId, actions }: { templateId?: string; actions?: ReactNode }) {
  const m = useMessages(studioMessages);
  const router = useRouter();
  const { data, error } = usePoll(() => apiFetch<{ projects: ProjectView[] }>("/projects"), { active: () => false, slowMs: 30_000 });
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const templateQuery = templateId ? `?template=${encodeURIComponent(templateId)}#create` : "";

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setCreateError(null);
    try {
      const { project } = await apiFetch<{ project: ProjectView }>("/projects", { method: "POST", json: { name } });
      router.push(`/projects/${project.id}${templateQuery}`);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dashboard-grid">
      <section className="dashboard-projects" aria-labelledby="studio-project-list-label">
        <h2 className="studio-project-list-title" id="studio-project-list-label">{templateId ? m.chooseProject : m.recent}</h2>
        {error && <p className="banner banner-error" role="alert">{error}</p>}
        {!data && !error && <p className="muted studio-list-state" aria-busy="true">{m.projectLoading}</p>}
        {data?.projects.length === 0 && <p className="empty-state studio-list-state">{m.empty}</p>}
        {data && data.projects.length > 0 && (
          <ul className="project-cards">
            {data.projects.map((p) => <ProjectCard key={p.id} project={p} href={`/projects/${p.id}${templateQuery}`} />)}
          </ul>
        )}
      </section>
      <aside className="dashboard-side">
        <form id="new-project-form" className="studio-new-project" onSubmit={create} aria-busy={busy}>
          <h2>{m.actionNew}</h2>
          <label htmlFor="new-project">{m.projectName}</label>
          <div className="studio-new-project-row">
            <input id="new-project" value={name} onChange={(e) => setName(e.target.value)} placeholder={m.projectPlaceholder} autoComplete="off" required maxLength={120} />
            <button disabled={busy}>{m.create}</button>
          </div>
          <p role="status" className={createError ? "error small" : "muted small"}>{createError || (busy ? m.creating : m.actionNewHint)}</p>
        </form>
        {actions}
      </aside>
    </div>
  );
}

function ProjectCard({ project, href }: { project: ProjectView; href: string }) {
  const m = useMessages(studioMessages);
  const locale = useLocale();
  const { data } = usePoll(() => apiFetch<{ assets: AssetEntry[] }>(`/projects/${project.id}/assets?view=workspace`), { active: () => false, slowMs: 60_000 });
  const art = data ? previewArtwork(data.assets) : [];
  const count = data?.assets.filter((a) => !a.asset.archivedAt).length;
  return (
    <li className="project-card">
      <Link href={href} aria-label={m.openProject(project.name)}>
        <span className="project-card-stage" data-loading={data ? undefined : ""}>
          {art.map((a) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={a.id} src={`/api/v1/projects/${project.id}/media/${a.fileId}`} alt="" loading="lazy" />
          ))}
          {data && art.length === 0 && <span className="project-card-empty">{m.noArtwork}</span>}
        </span>
        <span className="project-card-meta">
          <strong>{project.name}</strong>
          <span>
            <time dateTime={project.updatedAt}>{m.updated(new Date(project.updatedAt).toLocaleDateString(locale))}</time>
            {count !== undefined && <> · {m.assetCount(count)}</>}
          </span>
        </span>
      </Link>
    </li>
  );
}
