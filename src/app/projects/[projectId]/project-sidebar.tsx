"use client";

import Link from "next/link";
import { useSearchParams, useSelectedLayoutSegment } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useMessages } from "@/i18n/client";
import { studioMessages } from "@/i18n/messages/studio";
import { AssetBrowser } from "./asset-browser";
import styles from "./project-layout.module.css";

const COLLAPSE_KEY = "pixel-studio.sidebar-collapsed";

/** 16 px line glyphs: enough to recognise a destination in the collapsed rail. */
const ICONS: Record<string, string> = {
  create: "M8 2v12M2 8h12",
  library: "M2 3h5v4H2zM9 3h5v4H9zM2 9h5v4H2zM9 9h5v4H9z",
  animation: "M3 2l10 6-10 6z",
  export: "M8 2v8M4.5 6.5 8 10l3.5-3.5M2 13h12",
  equipment: "M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z",
  world: "M2 4l4-2 4 2 4-2v10l-4 2-4-2-4 2zM6 2v10M10 4v10",
  scenes: "M2 3h12v10H2zM2 10l4-3 3 2 2-1 3 2",
  dialogue: "M2 3h12v7H7l-3 3v-3H2z",
  ui: "M2 2h12v12H2zM2 6h12M6 6v8",
  activity: "M1 8h3l2-5 4 10 2-5h3",
  style: "M8 2a6 6 0 1 0 0 12c1 0 1-1 .5-2-.4-.8.2-1.5 1-1.5H12a2 2 0 0 0 2-2A6 6 0 0 0 8 2z",
  examples: "M3 2h7l3 3v9H3zM10 2v3h3",
};

function Glyph({ id }: { id: string }) {
  return (
    <svg className={styles.glyph} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d={ICONS[id] ?? ICONS.create} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function ProjectSidebar({ projectId, name }: { projectId: string; name: string }) {
  const m = useMessages(studioMessages);
  const segment = useSelectedLayoutSegment();
  const search = useSearchParams();
  const menuId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    // Restored after hydration: the server cannot know the preference, and an expanded first paint is the safe default.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of a browser-only preference.
    setCollapsed(window.localStorage.getItem(COLLAPSE_KEY) === "1");
  }, []);
  const base = `/projects/${encodeURIComponent(projectId)}`;
  const [view, repeatedView] = search.getAll("view");
  const [template, repeatedTemplate] = search.getAll("template");
  const current = segment ?? (repeatedView === undefined && (view === "library" || view === "activity" || view === "export" || view === "style") ? view : "create");

  function hrefForView(view?: "library" | "activity" | "export" | "style") {
    const query = new URLSearchParams();
    if (view) query.set("view", view);
    if (template && repeatedTemplate === undefined) query.set("template", template);
    return query.size ? `${base}?${query}` : base;
  }

  const groups = [
    {
      id: "workflow",
      label: m.workflow,
      items: [
        { id: "create", label: m.createStep, href: hrefForView() },
        { id: "library", label: m.assets, href: hrefForView("library") },
        { id: "animation", label: m.animateStep, href: `${base}/animation` },
        { id: "export", label: m.exportStep, href: hrefForView("export") },
      ],
    },
    {
      id: "production",
      label: m.production,
      items: [
        { id: "equipment", label: m.equipmentStep, href: `${base}/equipment` },
        { id: "world", label: m.world, href: `${base}/world` },
        { id: "scenes", label: m.scenes, href: `${base}/scenes` },
        { id: "dialogue", label: m.dialogue, href: `${base}/dialogue` },
        { id: "ui", label: m.ui, href: `${base}/ui` },
      ],
    },
    {
      id: "tools",
      label: m.tools,
      items: [
        { id: "activity", label: m.activity, href: hrefForView("activity") },
        { id: "style", label: m.style, href: hrefForView("style") },
        { id: "examples", label: m.examples, href: `/examples?project=${encodeURIComponent(projectId)}` },
      ],
    },
  ] as const;
  const currentLabel = current === "inpaint"
    ? m.inpaint
    : groups.flatMap(({ items }) => [...items]).find(({ id }) => id === current)?.label;

  function closeMenu() {
    if (!open || !toggleRef.current?.getClientRects().length) return;
    setOpen(false);
    toggleRef.current.focus();
  }

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    window.localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
  }

  return (
    <aside className={styles.sidebar} data-collapsed={collapsed} onKeyDown={(event) => {
      if (event.key === "Escape") closeMenu();
    }}>
      <div className={styles.head}>
        <div className={styles.headText}>
          <Link className={styles.projects} href="/"><span aria-hidden="true">←</span> {m.projects}</Link>
          <p className={styles.name}>{name}</p>
        </div>
        <button type="button" className={`ghost icon-button ${styles.collapse}`} aria-expanded={!collapsed} aria-label={collapsed ? m.expandSidebar : m.collapseSidebar} title={collapsed ? m.expandSidebar : m.collapseSidebar} onClick={toggleCollapsed}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 2.5h12v11H2zM6 2.5v11" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
        </button>
      </div>
      <button ref={toggleRef} type="button" className={`secondary ${styles.toggle}`} aria-controls={menuId} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={styles.toggleLabel}>
          <strong>{m.projectMenu}</strong>
          {currentLabel && <span>{currentLabel}</span>}
        </span>
        <svg className={styles.chevron} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m2 4 4 4 4-4" stroke="currentColor" fill="none" strokeWidth="1.5" />
        </svg>
      </button>
      <nav id={menuId} aria-label={m.workspace} className={styles.navigation} data-open={open}>
        {groups.map(({ id: groupId, label, items }) => (
          <div className={styles.group} key={groupId}>
            <p className={styles.groupLabel}>{label}</p>
            <ul>
              {items.map(({ id, label, href }) => (
                <li key={id}>
                  <Link href={href} aria-current={id === current ? "page" : undefined} onNavigate={closeMenu} title={collapsed ? label : undefined}>
                    <Glyph id={id} />
                    <span className={styles.itemLabel}>{label}</span>
                  </Link>
                </li>
              ))}
              {groupId === "tools" && current === "inpaint" && (
                <li><span aria-current="page"><Glyph id="style" /><span className={styles.itemLabel}>{m.inpaint}</span></span></li>
              )}
            </ul>
          </div>
        ))}
      </nav>
      {!collapsed && <AssetBrowser projectId={projectId} />}
    </aside>
  );
}
