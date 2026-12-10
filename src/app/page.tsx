import Link from "next/link";
import { studioMessages } from "@/i18n/messages/studio";
import { serverMessages } from "@/i18n/server";
import { ProjectList } from "./project-list";
import { HealthBanner } from "./client/health-banner";

export default async function HomePage({ searchParams }: PageProps<"/">) {
  const [m, query] = await Promise.all([serverMessages(studioMessages), searchParams]);
  const templateId = typeof query.template === "string" ? query.template : undefined;
  return (
    <main id="studio-content" tabIndex={-1} className="studio-main dashboard">
      <header className="studio-page-head">
        <h1>{m.dashboardTitle}</h1>
        <p>{m.dashboardLead}</p>
      </header>
      <HealthBanner warningsOnly />
      <ProjectList
        templateId={templateId}
        actions={
          <nav className="dashboard-actions" aria-label={m.quickActions}>
            <h2>{m.quickActions}</h2>
            <ul>
              <li>
                <Link href="/examples">
                  <span className="dashboard-action-art" aria-hidden="true">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/examples/ranger.png" alt="" width={32} height={32} />
                  </span>
                  <span><strong>{m.actionTemplates}</strong><small>{m.actionTemplatesHint}</small></span>
                </Link>
              </li>
              <li>
                <Link href="/settings">
                  <span className="dashboard-action-art" aria-hidden="true">
                    <svg viewBox="0 0 16 16" width="16" height="16"><path fill="currentColor" d="M2 3h12v2H2zm0 4h8v2H2zm0 4h10v2H2z" /></svg>
                  </span>
                  <span><strong>{m.actionSettings}</strong><small>{m.actionSettingsHint}</small></span>
                </Link>
              </li>
            </ul>
          </nav>
        }
      />
    </main>
  );
}
