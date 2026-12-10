import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { I18nProvider } from "@/i18n/client";
import { commonMessages } from "@/i18n/messages/common";
import { requestLocale } from "@/i18n/server";
import { StatusBar } from "./status-bar";
import { StudioNavigation } from "./studio-navigation";
import { parseTheme, THEME_COOKIE } from "./theme";
import "./globals.css";
import "./studio.css";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await requestLocale();
  const description = commonMessages[locale].appDescription;
  return {
    title: "Pixel Studio",
    description,
    icons: "/studio-icon.svg",
    openGraph: { title: "Pixel Studio", description, type: "website" },
    other: { "page-type": "software", "site-kind": "software" },
  };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [locale, jar] = await Promise.all([requestLocale(), cookies()]);
  const theme = parseTheme(jar.get(THEME_COOKIE)?.value);
  return (
    <html lang={locale} data-theme={theme} data-type="software" data-radius="sharp" data-buttons="tonal" data-motion="" suppressHydrationWarning>
      <head>
        {/* eslint-disable-next-line @next/next/no-css-tags -- Kit styles are kept as a separately loaded asset. */}
        <link rel="stylesheet" href="/assets/motion/motion.css" />
        <meta name="theme-color" content={theme === "dark" ? "#14161b" : "#f3f4f6"} />
      </head>
      <body>
        <I18nProvider locale={locale}>
          <div className="app-shell">
            <StudioNavigation theme={theme} />
            <div className="app-body">{children}</div>
            <StatusBar />
          </div>
        </I18nProvider>
      </body>
    </html>
  );
}
