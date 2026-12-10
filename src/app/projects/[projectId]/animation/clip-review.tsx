"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { SpriteProcessing } from "@/contracts/sprite-processing";
import { frameAt } from "@/domain/animation/timeline";
import type { inspectClip } from "@/server/animation/reprocess";
import type { RevisionView } from "@/server/catalog/catalog";
import { apiFetch } from "@/app/client/api";
import { useMessages, useText } from "@/i18n/client";
import type { TextValue } from "@/i18n/locales";
import { animationMessages } from "@/i18n/messages/animation";
import { cleanProcessing, ProcessingFields } from "./processing-fields";
import { errorText, mediaUrl } from "./shared";

/**
 * Comparison workspace for a generated clip (sheet route): base reference, raw
 * provider sheet, processed sheet, raw × processed frames, pivot and ground
 * overlays, native or enlarged previews, grid/scale/alpha measurements,
 * warnings and the transformation history. Reprocessing runs locally on the
 * kept raw sheet — previews first, publishing only on request, as a new
 * candidate; restore republishes an earlier revision. No provider call.
 */

type Inspection = ReturnType<typeof inspectClip>;
interface PreviewResult {
  processing: SpriteProcessing;
  frames: { frameId: string; src: string }[];
  warnings: TextValue[];
  sheet: SheetReport;
}
interface SheetReport {
  sheetSize?: [number, number];
  scale?: { factor: number };
  resampling?: { method: string };
  alpha?: { partialIn: number; partialOut: number };
  fidelity?: { visibleColors: number; visiblePixels: number };
  frames?: { frameId: string; regionRect: [number, number, number, number] }[];
}

const ZOOMS = [1, 2, 3] as const;

function useImages(srcs: string[]): Map<string, HTMLImageElement> {
  const [map, setMap] = useState(() => new Map<string, HTMLImageElement>());
  const key = srcs.join("|");
  useEffect(() => {
    let alive = true;
    const next = new Map<string, HTMLImageElement>();
    let pending = srcs.filter(Boolean).length;
    for (const src of srcs.filter(Boolean)) {
      const img = new Image();
      img.onload = img.onerror = () => {
        pending -= 1;
        if (alive && pending === 0) setMap(new Map(next));
      };
      img.src = src;
      next.set(src, img);
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return map;
}

/** One frame (or a cropped region of a sheet) at an integer zoom, optionally with pivot and ground line. */
function FrameCanvas({ img, rect, size, zoom, pivot, overlay, label }: {
  img: HTMLImageElement | undefined;
  rect?: [number, number, number, number];
  size: [number, number];
  zoom: number;
  pivot?: [number, number];
  overlay: boolean;
  label: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const [w, h] = size;
    c.width = w * zoom;
    c.height = h * zoom;
    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.imageSmoothingEnabled = false;
    if (img?.naturalWidth) {
      const [sx, sy, sw, sh] = rect ?? [0, 0, img.naturalWidth, img.naturalHeight];
      // A raw cell keeps its aspect inside the frame box (it is usually larger than the cell).
      const k = Math.min((w * zoom) / sw, (h * zoom) / sh);
      ctx.imageSmoothingEnabled = k < 1;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw * k, sh * k);
    }
    if (overlay && pivot) {
      ctx.strokeStyle = "rgba(0, 200, 255, 0.9)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, pivot[1] * zoom + 0.5);
      ctx.lineTo(c.width, pivot[1] * zoom + 0.5);
      ctx.stroke();
      ctx.strokeStyle = "rgba(255, 60, 120, 0.95)";
      ctx.beginPath();
      ctx.moveTo(pivot[0] * zoom - 6, pivot[1] * zoom + 0.5);
      ctx.lineTo(pivot[0] * zoom + 6, pivot[1] * zoom + 0.5);
      ctx.moveTo(pivot[0] * zoom + 0.5, pivot[1] * zoom - 6);
      ctx.lineTo(pivot[0] * zoom + 0.5, pivot[1] * zoom + 6);
      ctx.stroke();
    }
  }, [img, rect, size, zoom, pivot, overlay]);
  return <canvas ref={ref} className="pixel" aria-label={label} title={label} />;
}

export function ClipReview({ projectId, revision, onChanged }: { projectId: string; revision: RevisionView; onChanged: (revisionId: string, notice: string) => void }) {
  const m = useMessages(animationMessages);
  const t = m.review;
  const pm = m.processing;
  const text = useText();
  const [data, setData] = useState<Inspection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [overlay, setOverlay] = useState(true);
  const [processing, setProcessing] = useState<SpriteProcessing>({ mode: "native_detail" });
  const [selected, setSelected] = useState(0);
  const [previews, setPreviews] = useState<PreviewResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    let alive = true;
    apiFetch<Inspection>(`/projects/${projectId}/animation/inspect?revisionId=${encodeURIComponent(revision.id)}`)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setPreviews([]);
        setProcessing(d.processing && d.processing.mode !== "automatic" ? d.processing : { mode: d.recommendation?.mode ?? "native_detail" });
      })
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [projectId, revision.id]);

  const durations = useMemo(() => data?.frames.map((f) => f.durationMs) ?? [], [data]);
  const playback = data?.playback ?? "loop";
  // One clock drives every player, so the current revision and the previews show the same frame.
  useEffect(() => {
    if (!playing || durations.length === 0) return;
    const start = performance.now();
    let raf = 0;
    const tick = () => {
      setCurrent(frameAt(durations, performance.now() - start, playback));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, durations, playback]);

  const rawSrc = data?.raw.fileId ? mediaUrl(projectId, data.raw.fileId) : "";
  const frameSrcs = data?.frames.map((f) => (f.fileId ? mediaUrl(projectId, f.fileId) : "")) ?? [];
  const previewSrcs = previews.flatMap((p) => p.frames.map((f) => f.src));
  const images = useImages([rawSrc, ...frameSrcs, ...previewSrcs]);

  if (error) return <p className="small error">{error}</p>;
  if (!data) return <p className="small muted">{t.loading}</p>;

  const sheet = data.sheet as SheetReport | null;
  const cell = data.cell as [number, number];
  const pivot = data.pivot as [number, number];
  const ratio: [number, number] = sheet?.sheetSize && data.raw.size ? [data.raw.size[0] / sheet.sheetSize[0], data.raw.size[1] / sheet.sheetSize[1]] : [1, 1];
  const rawRect = (i: number): [number, number, number, number] | undefined => {
    const r = sheet?.frames?.[i]?.regionRect;
    return r ? [Math.round(r[0] * ratio[0]), Math.round(r[1] * ratio[1]), Math.round(r[2] * ratio[0]), Math.round(r[3] * ratio[1])] : undefined;
  };
  const offsetOf = (frameId: string) => processing.frameOffsets?.find((f) => f.frameId === frameId)?.offset ?? [0, 0];
  const selectedFrame = data.frames[selected]!;

  function setOffset(dx: number, dy: number) {
    const others = (processing.frameOffsets ?? []).filter((f) => f.frameId !== selectedFrame.frameId);
    setProcessing({ ...processing, frameOffsets: [...others, { frameId: selectedFrame.frameId, offset: [dx, dy] }] });
  }

  async function reprocess(p: SpriteProcessing, preview: boolean) {
    const res = await apiFetch<PreviewResult & { preview: boolean; revision?: RevisionView }>(`/projects/${projectId}/animation/reprocess`, {
      method: "POST",
      json: { clipRevisionId: revision.id, processing: cleanProcessing(p), preview },
    });
    return res;
  }

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const modeName = (mode: string | null | undefined) => (mode ? (pm.modes as Record<string, string>)[mode] ?? mode : "");
  const grid = data.grid;
  return (
    <section className="clip-review" aria-label={t.heading} aria-busy={busy}>
      <h3>{t.heading}</h3>
      <div className="row small review-toolbar">
        <label>
          {t.zoom}
          <select aria-label={t.zoom} value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
            {ZOOMS.map((z) => (
              <option key={z} value={z}>
                {z === 1 ? `1× · ${t.native}` : `${z}×`}
              </option>
            ))}
          </select>
        </label>
        <label className="row">
          <input type="checkbox" checked={overlay} onChange={(e) => setOverlay(e.target.checked)} /> {t.overlays}
        </label>
        <button type="button" className="secondary" onClick={() => setPlaying(!playing)}>
          {playing ? t.pause : t.play}
        </button>
        {rawSrc && (
          <a className="button secondary" href={rawSrc} download={`${revision.id}-raw.png`}>
            {t.download}
          </a>
        )}
      </div>

      <div className="review-sources">
        {data.reference?.fileId && (
          <figure>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="pixel" src={mediaUrl(projectId, data.reference.fileId)} alt={t.reference} width={data.reference.size[0] * zoom} height={data.reference.size[1] * zoom} />
            <figcaption className="small">
              {t.reference} · {data.reference.assetName} · {t.size(...(data.reference.size as [number, number]))}
            </figcaption>
          </figure>
        )}
        {rawSrc && (
          <figure className="review-raw">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="pixel" src={rawSrc} alt={t.raw} />
            <figcaption className="small">
              {t.raw}
              {data.raw.size ? ` · ${t.size(data.raw.size[0], data.raw.size[1])}` : ""}
            </figcaption>
          </figure>
        )}
        {data.strip.fileId && (
          <figure className="review-raw">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="pixel" src={mediaUrl(projectId, data.strip.fileId)} alt={t.processed} />
            <figcaption className="small">
              {t.processed} · {t.size(cell[0] * data.frames.length, cell[1])}
            </figcaption>
          </figure>
        )}
      </div>

      <ul className="small review-measures">
        <li>
          <strong>{t.grid}:</strong>{" "}
          {!grid ? "—" : grid.skipped ? t.gridSkipped : !grid.detected ? t.gridNone : `${t.gridValue(grid.cellPx ?? 1, grid.grid?.[0] ?? 0, grid.grid?.[1] ?? 0, grid.agreement ?? 0, grid.agreementOver ?? "image")}${grid.forced ? t.gridForced : ""}`}
        </li>
        {sheet?.scale && <li>{t.scale(sheet.scale.factor, sheet.resampling?.method ?? "pixel")}</li>}
        {sheet?.alpha && <li>{t.alpha(sheet.alpha.partialIn, sheet.alpha.partialOut)}</li>}
        {sheet?.fidelity && <li>{t.fidelity(sheet.fidelity.visibleColors, sheet.fidelity.visiblePixels)}</li>}
        <li>
          {pm.label}: {modeName(data.processing?.mode)} · {t.size(cell[0], cell[1])}
        </li>
      </ul>

      <h4>{t.frames}</h4>
      <div className="review-frames">
        {data.frames.map((f, i) => (
          <button key={f.frameId} type="button" className={`review-frame ${i === selected ? "selected" : ""} ${i === current ? "current" : ""}`} onClick={() => setSelected(i)}>
            <FrameCanvas img={images.get(rawSrc)} rect={rawRect(i)} size={cell} zoom={zoom} overlay={false} label={`${t.raw} ${f.frameId}`} />
            <FrameCanvas img={images.get(frameSrcs[i]!)} size={cell} zoom={zoom} pivot={pivot} overlay={overlay} label={`${t.processed} ${f.frameId}`} />
            <span className="small">{t.frameN(f.frameId, f.durationMs)}</span>
          </button>
        ))}
      </div>

      <h4>{t.playing}</h4>
      <div className="review-players">
        <figure>
          <FrameCanvas img={images.get(frameSrcs[current] ?? "")} size={cell} zoom={zoom} pivot={pivot} overlay={overlay} label={t.currentRevision(revision.number)} />
          <figcaption className="small">{t.currentRevision(revision.number)} · {modeName(data.processing?.mode)}</figcaption>
        </figure>
        {previews.map((p, k) => (
          <figure key={k}>
            <FrameCanvas img={images.get(p.frames[current]?.src ?? "")} size={cell} zoom={zoom} pivot={pivot} overlay={overlay} label={t.previewOf(modeName(p.processing.mode))} />
            <figcaption className="small">
              {t.previewOf(modeName(p.processing.mode))}
              {p.sheet.fidelity ? ` · ${t.fidelity(p.sheet.fidelity.visibleColors, p.sheet.fidelity.visiblePixels)}` : ""}
              {p.warnings.map((w, i) => (
                <span key={i} className="error">
                  {" "}
                  · {text(w)}
                </span>
              ))}
            </figcaption>
          </figure>
        ))}
      </div>

      {data.warnings.length > 0 && (
        <>
          <h4>{t.warnings}</h4>
          {data.warnings.map((w, i) => (
            <p key={i} className="banner banner-warn small">
              {text(w)}
            </p>
          ))}
        </>
      )}

      <div className="review-columns">
      <div className="review-block">
      <h4>{t.reprocess}</h4>
      <p className="small muted">{t.noProviderCall}</p>
      {!data.reprocessable.ok ? (
        <p className="banner banner-error small">
          {t.notReprocessable} {text((data.reprocessable as { reason: TextValue }).reason)}
        </p>
      ) : (
        <>
          <ProcessingFields value={processing} onChange={setProcessing} recommendation={data.recommendation} />
          <div className="row small review-offset">
            <span>
              {t.frameOffset} · {selectedFrame.frameId}
            </span>
            <input aria-label="dx" type="number" min={-512} max={512} value={offsetOf(selectedFrame.frameId)[0]} onChange={(e) => setOffset(Math.round(Number(e.target.value) || 0), offsetOf(selectedFrame.frameId)[1])} />
            <input aria-label="dy" type="number" min={-512} max={512} value={offsetOf(selectedFrame.frameId)[1]} onChange={(e) => setOffset(offsetOf(selectedFrame.frameId)[0], Math.round(Number(e.target.value) || 0))} />
          </div>
          <div className="row">
            <button type="button" className="secondary" disabled={busy} onClick={() => act(async () => setPreviews([await reprocess(processing, true)]))}>
              {t.preview}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => act(async () => setPreviews(await Promise.all([reprocess({ mode: "native_detail" }, true), reprocess({ mode: "strict_pixel_art" }, true)])))}
            >
              {t.compareModes}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  const res = await reprocess(processing, false);
                  onChanged(res.revision!.id, t.published(res.revision!.number));
                })
              }
            >
              {t.publish}
            </button>
          </div>
        </>
      )}
      {busy && <p className="small muted progress-pending" role="status">{t.loading}</p>}
      {message && <p className="banner small" role="status">{message}</p>}
      </div>

      <div className="review-block">
      <h4>{t.history}</h4>
      <ol className="small list review-history">
        {data.history.map((h) => (
          <li key={h.revisionId} aria-current={h.revisionId === revision.id ? "true" : undefined}>
            {t.historyEntry(h.number, h.operation, modeName(h.mode))} · {h.status}
            {h.revisionId === revision.id ? ` · ${t.current}` : (
              <>
                {" "}
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const res = await apiFetch<{ revision: RevisionView; unchanged: boolean }>(`/projects/${projectId}/animation/restore`, { method: "POST", json: { clipRevisionId: h.revisionId } });
                      onChanged(res.revision.id, t.restored(res.revision.number));
                    })
                  }
                >
                  {t.restore}
                </button>
              </>
            )}
          </li>
        ))}
      </ol>
      <details className="small">
        <summary>{t.steps}</summary>
        <ol>
          {data.steps.map((s, i) => (
            <li key={i}>
              <code>{String((s as { operation?: string }).operation ?? "?")}</code> {(s as { skipped?: boolean }).skipped ? `· ${t.gridSkipped}` : ""}
            </li>
          ))}
        </ol>
      </details>
      </div>
      </div>
    </section>
  );
}
