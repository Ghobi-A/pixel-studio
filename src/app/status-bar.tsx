"use client";

import { useMessages } from "@/i18n/client";
import { studioMessages } from "@/i18n/messages/studio";
import { apiFetch, type Health } from "./client/api";
import { usePoll } from "./client/use-poll";

export type StudioStatus = "checking" | "ready" | "worker" | "python" | "unreachable";

/** Worst problem first: an unreachable server hides everything else, then the worker, then Python. */
export function studioStatus(health: Health | null | undefined, error: string | null | undefined): StudioStatus {
  if (error) return "unreachable";
  if (!health) return "checking";
  if (!health.worker.online) return "worker";
  if (!health.python.ok) return "python";
  return "ready";
}

/** Persistent footer: whether generation can run right now, and what this workspace targets. Details stay in the health banner. */
export function StatusBar() {
  const m = useMessages(studioMessages);
  const { data, error } = usePoll(() => apiFetch<Health>("/health"), { active: () => false, fastMs: 5000, slowMs: 10_000 });
  const status = studioStatus(data, error);
  const label = {
    checking: m.statusChecking,
    ready: m.statusReady,
    worker: m.statusWorkerDown,
    python: m.statusPythonDown,
    unreachable: m.statusUnreachable,
  }[status];
  return (
    <footer className="studio-status" aria-label={m.statusLabel}>
      <span className="studio-status-item" data-status={status} role="status">
        <span className="studio-status-dot" aria-hidden="true" />
        {label}
      </span>
      <span className="studio-status-scope">{m.statusScope}</span>
    </footer>
  );
}
