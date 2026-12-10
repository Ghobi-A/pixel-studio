"use client";

import { useState } from "react";
import type { ClipPayload } from "@/contracts";
import type { RevisionView } from "@/server/catalog/catalog";
import { apiFetch } from "@/app/client/api";
import { useMessages, useText } from "@/i18n/client";
import type { TextValue } from "@/i18n/locales";
import { frameToolsMessages } from "@/i18n/messages/frame-tools";
import { errorText } from "./shared";

interface Analysis {
  analysis: {
    loop: { checked: boolean; ok: boolean; warnings: TextValue[] };
    alignment: { groundSpreadYPx: number; footSpreadXPx: number; warnings: TextValue[] };
  };
  plan: { suggestions: { afterFrameId: string; localInbetweens: number }[] };
}
interface Published {
  revision: RevisionView;
  unchanged?: boolean;
}

/** Local frame editing for one clip revision. Every action publishes a candidate (selected via onSaved). */
export function FrameToolsPanel({ projectId, revision, onSaved }: { projectId: string; revision: RevisionView; onSaved: (revisionId: string) => void }) {
  const t = useMessages(frameToolsMessages);
  const text = useText();
  const clip = revision.payload as ClipPayload;
  const [frameId, setFrameId] = useState(clip.frames[0]!.frameId);
  const frame = clip.frames.find((f) => f.frameId === frameId) ?? clip.frames[0]!;
  const index = clip.frames.indexOf(frame);
  const [duration, setDuration] = useState<string>("");
  const [mode, setMode] = useState<"both" | "ground" | "foot">("both");
  const [engine, setEngine] = useState<"shift" | "blend">("shift");
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hasEvents = clip.events.some((e) => e.frameId === frame.frameId);
  const fallback = clip.frames.find((f) => f.frameId !== frame.frameId)?.frameId;

  async function post<T>(body: Record<string, unknown>): Promise<T | null> {
    setBusy(true);
    setStatus(null);
    try {
      return await apiFetch<T>(`/projects/${projectId}/animation/frames`, { method: "POST", json: { clipRevisionId: revision.id, ...body } });
    } catch (err) {
      setStatus(errorText(err));
      return null;
    } finally {
      setBusy(false);
    }
  }
  async function publish(body: Record<string, unknown>) {
    const res = await post<Published>(body);
    if (!res) return;
    if (res.unchanged) return setStatus(t.unchanged);
    setStatus(t.created(res.revision.number));
    onSaved(res.revision.id);
  }
  const edit = (e: Record<string, unknown>) => publish({ action: "edit", edits: [e] });

  return (
    <details className="panel frame-tools">
      <summary>{t.heading}</summary>
      <p className="small muted">{t.note}</p>
      <div className="row">
        <button type="button" className="secondary" disabled={busy} onClick={async () => setAnalysis(await post<Analysis>({ action: "analyze" }))}>
          {t.analyze}
        </button>
      </div>
      {analysis && (
        <div className="small" data-testid="frame-analysis">
          <p>{!analysis.analysis.loop.checked ? t.loopNotChecked : analysis.analysis.loop.ok ? t.loopOk : t.loopIssue}</p>
          {[...analysis.analysis.loop.warnings, ...analysis.analysis.alignment.warnings].map((w, i) => (
            <p key={i} className="banner banner-warn small">{text(w)}</p>
          ))}
          <p>{t.groundSpread(analysis.analysis.alignment.groundSpreadYPx, analysis.analysis.alignment.footSpreadXPx)}</p>
          {analysis.plan.suggestions.length > 0 && <p>{t.suggestions(analysis.plan.suggestions.length)}</p>}
        </div>
      )}
      <div className="row">
        <label>
          {t.frame}{" "}
          <select value={frame.frameId} onChange={(e) => (setFrameId(e.target.value), setDuration(""))}>
            {clip.frames.map((f) => (
              <option key={f.frameId} value={f.frameId}>{`${f.frameId} · ${f.durationMs}ms`}</option>
            ))}
          </select>
        </label>
        <label>
          {t.duration}{" "}
          <input type="number" min={1} max={60000} value={duration || frame.durationMs} onChange={(e) => setDuration(e.target.value)} />
        </label>
        <button type="button" disabled={busy || !duration} onClick={() => edit({ op: "set_duration", frameId: frame.frameId, durationMs: Number(duration) })}>{t.setDuration}</button>
      </div>
      <div className="row">
        <button type="button" className="secondary" disabled={busy} onClick={() => edit({ op: "duplicate", frameId: frame.frameId })}>{t.duplicate}</button>
        <button type="button" className="secondary" disabled={busy || index === 0} onClick={() => edit({ op: "move", frameId: frame.frameId, toIndex: index - 1 })}>{t.moveEarlier}</button>
        <button type="button" className="secondary" disabled={busy || index === clip.frames.length - 1} onClick={() => edit({ op: "move", frameId: frame.frameId, toIndex: index + 1 })}>{t.moveLater}</button>
        <button
          type="button"
          className="secondary"
          disabled={busy || clip.frames.length < 2}
          title={hasEvents && fallback ? `${t.moveEventsTo} ${fallback}` : undefined}
          onClick={() => edit({ op: "delete", frameId: frame.frameId, ...(hasEvents && fallback ? { moveEventsTo: fallback } : {}) })}
        >
          {t.remove}
        </button>
      </div>
      <div className="row">
        <label>
          {t.alignMode}{" "}
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            {(["both", "ground", "foot"] as const).map((m) => <option key={m} value={m}>{t.alignModes[m]}</option>)}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={() => publish({ action: "align", mode })}>{t.align}</button>
      </div>
      <div className="row">
        <label>
          {t.engine}{" "}
          <select value={engine} onChange={(e) => setEngine(e.target.value as typeof engine)}>
            {(["shift", "blend"] as const).map((m) => <option key={m} value={m}>{t.engines[m]}</option>)}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={() => publish({ action: "inbetween", engine })}>{t.inbetween}</button>
      </div>
      {status && <p className="small" role="status">{status}</p>}
    </details>
  );
}
