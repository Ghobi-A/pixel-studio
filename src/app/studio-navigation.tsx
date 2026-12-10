"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { LocaleSwitch, useMessages } from "@/i18n/client";
import { studioMessages } from "@/i18n/messages/studio";
import { THEME_COOKIE, type Theme } from "./theme";

/** Compact application bar: brand, global destinations, theme and language. Project navigation lives in the project sidebar. */
export function StudioNavigation({ theme }: { theme: Theme }) {
  const path = usePathname();
  const m = useMessages(studioMessages);
  const links = [
    { href: "/", label: m.projects, active: path === "/" },
    { href: "/examples", label: m.examples, active: path === "/examples" },
    { href: "/settings", label: m.settings, active: path === "/settings" },
  ];
  return (
    <header className="studio-header">
      <a className="studio-skip skip-link" href="#studio-content">{m.skip}</a>
      <Link href="/" className="studio-brand" aria-label="Pixel Studio">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2 2h9v9H2zm11 0h9v9h-9zM2 13h9v9H2zm11 0h5v5h-5z" /></svg>
        Pixel Studio
      </Link>
      <nav className="studio-nav" aria-label={m.navigation}>
        {links.map(({ href, label, active }) => <Link key={href} href={href} aria-current={active ? "page" : undefined}>{label}</Link>)}
      </nav>
      <div className="studio-header-tools">
        <ThemeSwitch initial={theme} />
        <label className="studio-language-field">
          <span className="visually-hidden">{m.language}</span>
          <LocaleSwitch className="studio-language" />
        </label>
      </div>
    </header>
  );
}

function ThemeSwitch({ initial }: { initial: Theme }) {
  const m = useMessages(studioMessages);
  const [theme, setTheme] = useState<Theme>(initial);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const next: Theme = theme === "dark" ? "light" : "dark";
  const nextLabel = next === "dark" ? m.themeDark : m.themeLight;
  return (
    <button
      type="button"
      className="ghost icon-button"
      aria-label={m.switchTheme(nextLabel)}
      title={m.switchTheme(nextLabel)}
      onClick={() => {
        document.cookie = `${THEME_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
        setTheme(next);
      }}
    >
      {theme === "dark" ? (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M6.2 1.3a6.5 6.5 0 1 0 8.5 8.5A5.5 5.5 0 0 1 6.2 1.3Z" /></svg>
      ) : (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="3.2" fill="currentColor" /><path stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" d="M8 1v1.6M8 13.4V15M1 8h1.6M13.4 8H15M3 3l1.1 1.1M11.9 11.9 13 13M3 13l1.1-1.1M11.9 4.1 13 3" /></svg>
      )}
    </button>
  );
}
