"use client";

import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { useMessages } from "@/i18n/client";
import { commonMessages, labelOf } from "@/i18n/messages/common";
import { studioMessages } from "@/i18n/messages/studio";
import { apiFetch } from "@/app/client/api";
import { browseAssets, type AssetEntry, type AssetFilter } from "@/app/client/asset-browser";
import { usePoll } from "@/app/client/use-poll";
import styles from "./project-layout.module.css";

/** Sidebar asset browser: every asset of the project as a thumbnail, grouped by character, searchable and filterable. */
export function AssetBrowser({ projectId }: { projectId: string }) {
  const m = useMessages(studioMessages);
  const c = useMessages(commonMessages);
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AssetFilter>("all");
  const base = `/projects/${encodeURIComponent(projectId)}`;
  const { data, error } = usePoll(() => apiFetch<{ assets: AssetEntry[] }>(`${base}/assets?view=workspace`), { active: () => false, slowMs: 20_000 });
  const groups = useMemo(() => (data ? browseAssets(data.assets, { query, filter }) : []), [data, query, filter]);
  const total = data?.assets.filter((a) => !a.asset.archivedAt).length ?? 0;
  const filters: [AssetFilter, string][] = [["all", m.filterAll], ["characters", m.filterCharacters], ["clips", m.filterClips], ["other", m.filterOther]];

  return (
    <section className={styles.browser} aria-label={m.assetBrowser}>
      <div className={styles.browserHead}>
        <h2>{m.assetBrowser}</h2>
        {data && <span className={styles.count}>{m.assetCount(total)}</span>}
      </div>
      <label htmlFor={searchId} className="visually-hidden">{m.searchAssets}</label>
      <input id={searchId} type="search" className={styles.search} placeholder={m.searchAssets} value={query} onChange={(e) => setQuery(e.target.value)} autoComplete="off" />
      <div className={styles.filters} role="group" aria-label={m.assetFilter}>
        {filters.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>
        ))}
      </div>
      <div className={styles.browserList}>
        {error && !data && <p className="small error" role="alert">{error}</p>}
        {!data && !error && <p className="small muted">{m.assetsLoading}</p>}
        {data && total === 0 && <p className={`small muted ${styles.browserEmpty}`}>{m.noAssets}</p>}
        {data && total > 0 && groups.length === 0 && <p className={`small muted ${styles.browserEmpty}`}>{m.noMatches}</p>}
        {groups.map((group) => (
          <div key={group.character ?? "\u0000other"} className={styles.assetGroup}>
            <p className={styles.assetGroupLabel}>{group.character ?? m.otherAssets}</p>
            <ul>
              {group.items.map((item) => (
                <li key={item.id}>
                  <Link href={item.kind === "clip" || (item.family === "character" && item.kind === "base") ? `${base}/animation` : `${base}?view=library`} title={item.name}>
                    <span className={styles.thumb}>
                      {item.thumbFileId && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={`/api/v1${base}/media/${item.thumbFileId}`} alt="" loading="lazy" />
                      )}
                    </span>
                    <span className={styles.assetText}>
                      <span className={styles.assetName}>{item.label}</span>
                      <span className={styles.assetMeta}>
                        {item.kind}
                        {item.status && item.status !== "approved" && <> · <span className={`state-${item.status}`}>{labelOf(c.revisionStatus, item.status)}</span></>}
                      </span>
                    </span>
                    {item.approved && <span className={styles.approvedDot} aria-label={m.approvedMark} role="img" />}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
