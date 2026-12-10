"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipPayload } from "@/contracts";
import { frameAt } from "@/domain/animation/timeline";
import type { inspectClip } from "@/server/animation/reprocess";
import type { AssetView, RevisionView } from "@/server/catalog/catalog";
import { apiFetch } from "@/app/client/api";
import { encodeGif } from "@/app/client/gif";
import { type GenerationPrompt } from "@/app/client/generation-gallery";
import { alphaBounds, clampZoom, downloadName, fitZoom, frameStartMs, stepZoom, type Vec, zoomAround } from "@/app/client/viewer-math";
import { useLocale, useMessages, useText } from "@/i18n/client";
import type { TextValue } from "@/i18n/locales";
import { animationMessages } from "@/i18n/messages/animation";
import { commonMessages, labelOf } from "@/i18n/messages/common";
import { viewerMessages } from "@/i18n/messages/viewer";
import { clipFrameLayers, errorText, type LayerDraw, mediaUrl } from "./shared";

/**
 * Immersive viewer for one generated clip revision: fit / actual size / free
 * zoom with drag panning, preview backgrounds and filtering, raw, reference,
 * sheet and frame modes, side-by-side comparison sharing zoom, pan and the
 * playback clock, a large timeline, overlays, a collapsible inspector and
 * downloads. Everything is display-only: the stored pixels are drawn 1:1 into
 * native-size canvases and only scaled by CSS.
 */

type Inspection = ReturnType<typeof inspectClip>;
export type ViewMode = "frame" | "rawFrame" | "raw" | "sheet" | "reference";
type Bg = "checker" | "black" | "white" | "custom";
const MODES: ViewMode[] = ["frame", "rawFrame", "raw", "sheet", "reference"];
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];

interface SheetReport {
  sheetSize?: [number, number];
  frames?: { regionRect: [number, number, number, number] }[];
}

/** One drawable view of a revision in native pixels; `scale` maps it to the clip's logical size. */
interface Source {
  width: number;
  height: number;
  scale: number;
  draw: (ctx: CanvasRenderingContext2D, frame: number, onion: boolean) => void;
  pivots: (frame: number) => Vec[];
  region: (frame: number) => [number, number, number, number];
}

export function useImages(srcs: string[]): Map<string, HTMLImageElement> {
  const [map, setMap] = useState(() => new Map<string, HTMLImageElement>());
  const key = [...new Set(srcs.filter(Boolean))].sort().join("|");
  useEffect(() => {
    let alive = true;
    const list = key ? key.split("|") : [];
    const next = new Map<string, HTMLImageElement>();
    let pending = list.length;
    for (const src of list) {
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
  }, [key]);
  return map;
}

export function drawLayers(ctx: CanvasRenderingContext2D, layers: LayerDraw[], images: Map<string, HTMLImageElement>, dx = 0) {
  for (const l of layers) {
    const img = images.get(l.src);
    if (!img?.naturalWidth) continue;
    const [rx, ry, rw, rh] = l.rect;
    ctx.drawImage(img, rx, ry, rw, rh, dx + l.offset[0], l.offset[1], rw, rh);
  }
}

/** Builds the drawable source for `mode`, or `null` when the revision has no such image. */
function buildSource(mode: ViewMode, revision: RevisionView, inspection: Inspection | null, layers: LayerDraw[][], images: Map<string, HTMLImageElement>, projectId: string): Source | null {
  const clip = revision.payload as ClipPayload;
  const [w, h] = clip.logicalSize;
  const n = clip.frames.length;
  const pivot = clip.pivot as Vec;
  const full = (W: number, H: number) => () => [0, 0, W, H] as [number, number, number, number];
  if (mode === "frame") {
    return {
      width: w, height: h, scale: 1,
      draw: (ctx, i, onion) => {
        if (onion && n > 1) {
          ctx.globalAlpha = 0.3;
          drawLayers(ctx, layers[(i - 1 + n) % n] ?? [], images);
          ctx.globalAlpha = 1;
        }
        drawLayers(ctx, layers[i] ?? [], images);
      },
      pivots: () => [pivot],
      region: full(w, h),
    };
  }
  if (mode === "sheet") {
    return {
      width: w * n, height: h, scale: 1,
      draw: (ctx) => layers.forEach((f, i) => drawLayers(ctx, f, images, i * w)),
      pivots: () => layers.map((_, i) => [pivot[0] + i * w, pivot[1]] as Vec),
      region: (i) => [i * w, 0, w, h],
    };
  }
  if (mode === "reference") {
    const ref = inspection?.reference;
    const img = ref?.fileId ? images.get(mediaUrl(projectId, ref.fileId)) : undefined;
    if (!ref || !img?.naturalWidth) return null;
    return {
      width: img.naturalWidth, height: img.naturalHeight, scale: 1,
      draw: (ctx) => ctx.drawImage(img, 0, 0),
      pivots: () => [ref.groundOrigin as Vec],
      region: full(img.naturalWidth, img.naturalHeight),
    };
  }
  const raw = inspection?.raw.fileId ? images.get(mediaUrl(projectId, inspection.raw.fileId)) : undefined;
  if (!raw?.naturalWidth) return null;
  const sheet = inspection?.sheet as SheetReport | null | undefined;
  const ratio: Vec = sheet?.sheetSize ? [raw.naturalWidth / sheet.sheetSize[0], raw.naturalHeight / sheet.sheetSize[1]] : [1, 1];
  if (mode === "raw") {
    return {
      width: raw.naturalWidth, height: raw.naturalHeight, scale: 1 / ratio[0],
      draw: (ctx) => ctx.drawImage(raw, 0, 0),
      pivots: () => [],
      region: full(raw.naturalWidth, raw.naturalHeight),
    };
  }
  // rawFrame: the raw cell of each frame, shown at the processed frame's display size.
  const rects = sheet?.frames?.map((f) => f.regionRect.map((v, k) => Math.round(v * ratio[k % 2]!)) as [number, number, number, number]);
  if (!rects || rects.length === 0) return null;
  const [, , rw, rh] = rects[0]!;
  const k = Math.min(rw / w, rh / h);
  const drawCell = (ctx: CanvasRenderingContext2D, i: number) => {
    const r = rects[i] ?? rects[0]!;
    ctx.drawImage(raw, r[0], r[1], r[2], r[3], 0, 0, r[2], r[3]);
  };
  return {
    width: rw, height: rh, scale: 1 / k,
    draw: (ctx, i, onion) => {
      if (onion && n > 1) {
        ctx.globalAlpha = 0.3;
        drawCell(ctx, (i - 1 + n) % n);
        ctx.globalAlpha = 1;
      }
      drawCell(ctx, i);
    },
    pivots: () => [[pivot[0] * k, pivot[1] * k]],
    region: full(rw, rh),
  };
}

/** Opaque bounds of the current frame (without onion skin), in source pixels. */
function measureBox(source: Source, frame: number): [number, number, number, number] | null {
  const [rx, ry, rw, rh] = source.region(frame);
  const probe = document.createElement("canvas");
  probe.width = source.width;
  probe.height = source.height;
  const ctx = probe.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  source.draw(ctx, frame, false);
  try {
    const b = alphaBounds(ctx.getImageData(rx, ry, rw, rh).data, rw, rh);
    return b ? [b[0] + rx, b[1] + ry, b[2], b[3]] : null;
  } catch {
    return null;
  }
}

interface PaneProps {
  label: string;
  source: Source | null;
  frame: number;
  zoom: number;
  pan: Vec;
  smooth: boolean;
  bg: Bg;
  custom: string;
  overlays: { pivot: boolean; bbox: boolean; onion: boolean };
  loading: boolean;
  loadingText: string;
  unavailable: string;
  onPan: (pan: Vec) => void;
  onWheelZoom: (factor: number, anchor: Vec) => void;
  measureRef?: (el: HTMLDivElement | null) => void;
}

function Pane({ label, source, frame, zoom, pan, smooth, bg, custom, overlays, loading, loadingText, unavailable, onPan, onWheelZoom, measureRef }: PaneProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<HTMLDivElement | null>(null);
  const bbox = useMemo(() => (overlays.bbox && source ? measureBox(source, frame) : null), [overlays.bbox, source, frame]);
  const drag = useRef<{ x: number; y: number; pan: Vec } | null>(null);
  const setViewport = useCallback((el: HTMLDivElement | null) => {
    viewport.current = el;
    measureRef?.(el);
  }, [measureRef]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !source) return;
    c.width = source.width;
    c.height = source.height;
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, c.width, c.height);
    source.draw(ctx, frame, overlays.onion);
  }, [source, frame, overlays.onion]);

  // Wheel zoom needs a non-passive listener to keep the page from scrolling.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      onWheelZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2]);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [onWheelZoom]);

  const display = source ? zoom * source.scale : 1;
  const style: React.CSSProperties = bg === "custom" ? { background: custom } : {};
  return (
    <div
      className={`viewer-pane viewer-bg-${bg}`}
      style={style}
      ref={setViewport}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, pan };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) onPan([d.pan[0] + e.clientX - d.x, d.pan[1] + e.clientY - d.y]);
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    >
      {source ? (
        <div
          className="viewer-art"
          style={{ width: source.width, height: source.height, transform: `translate(-50%, -50%) translate(${pan[0]}px, ${pan[1]}px) scale(${display})` }}
        >
          <canvas ref={canvas} role="img" aria-label={label} className={smooth ? "viewer-smooth" : "viewer-nearest"} data-zoom={zoom} />
          {(overlays.pivot || bbox) && (
            <svg className="viewer-overlay" viewBox={`0 0 ${source.width} ${source.height}`} width={source.width} height={source.height} aria-hidden="true">
              {bbox && <rect x={bbox[0]} y={bbox[1]} width={bbox[2]} height={bbox[3]} fill="none" stroke="#3fd0ff" strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" data-testid="viewer-bbox" />}
              {overlays.pivot &&
                source.pivots(frame).map(([x, y], i) => (
                  <g key={i} stroke="#ff3d9a" strokeWidth={1.5} vectorEffect="non-scaling-stroke">
                    <line x1={0} x2={source.width} y1={y} y2={y} stroke="#3fd0ff" strokeOpacity={0.6} vectorEffect="non-scaling-stroke" />
                    <line x1={x - 6 / display} x2={x + 6 / display} y1={y} y2={y} vectorEffect="non-scaling-stroke" />
                    <line x1={x} x2={x} y1={y - 6 / display} y2={y + 6 / display} vectorEffect="non-scaling-stroke" />
                  </g>
                ))}
            </svg>
          )}
        </div>
      ) : (
        <p className="viewer-empty small">{loading ? loadingText : unavailable}</p>
      )}
      <span className="viewer-pane-label small">{label}</span>
    </div>
  );
}

function FrameThumb({ layers, images, size, display }: { layers: LayerDraw[]; images: Map<string, HTMLImageElement>; size: Vec; display: Vec }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    c.width = size[0];
    c.height = size[1];
    const ctx = c.getContext("2d")!;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, c.width, c.height);
    drawLayers(ctx, layers, images);
  }, [layers, images, size]);
  return <canvas ref={ref} className="viewer-thumb" aria-hidden="true" style={{ width: display[0], height: display[1] }} />;
}

function canvasBlob(source: Source, frames: number[]): Promise<Blob> {
  const c = document.createElement("canvas");
  c.width = source.width;
  c.height = source.height;
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingEnabled = false;
  for (const f of frames) source.draw(ctx, f, false);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob"))), "image/png"));
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface ViewerProps {
  projectId: string;
  asset: AssetView;
  revisions: RevisionView[];
  revisionId: string;
  promptFor: (revision: RevisionView) => GenerationPrompt | null;
  onClose: () => void;
}

export function ArtworkViewer({ projectId, asset, revisions, revisionId, promptFor, onClose }: ViewerProps) {
  const v = useMessages(viewerMessages).viewer;
  const am = useMessages(animationMessages);
  const c = useMessages(commonMessages);
  const text = useText();
  const locale = useLocale();
  const sorted = useMemo(() => [...revisions].sort((a, b) => b.number - a.number), [revisions]);
  const [shownId, setShownId] = useState(revisionId);
  const revision = sorted.find((r) => r.id === shownId) ?? sorted[0]!;
  const [mode, setMode] = useState<ViewMode>("frame");
  const [compare, setCompare] = useState(false);
  const [compareMode, setCompareMode] = useState<ViewMode>("rawFrame");
  const [compareId, setCompareId] = useState(revision.id);
  const compareRevision = sorted.find((r) => r.id === compareId) ?? revision;
  const [manualZoom, setZoom] = useState(1);
  const [manualPan, setPan] = useState<Vec>([0, 0]);
  const [autoFit, setAutoFit] = useState(true);
  const [bg, setBg] = useState<Bg>("checker");
  const [custom, setCustom] = useState("#2f6f4f");
  const [smooth, setSmooth] = useState(false);
  const [overlays, setOverlays] = useState({ pivot: false, bbox: false, onion: false });
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(true);
  const [current, setCurrent] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [inspections, setInspections] = useState<Record<string, Inspection | { error: string }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [stageSize, setStageSize] = useState<Vec>([0, 0]);
  const observer = useRef<ResizeObserver | null>(null);

  const clip = revision.payload as ClipPayload;
  const n = clip.frames.length;
  const durations = useMemo(() => clip.frames.map((f) => f.durationMs), [clip]);
  const frame = Math.min(current, n - 1);

  // Inspection (raw, reference, warnings, history) for every revision on screen.
  useEffect(() => {
    for (const id of new Set([revision.id, compareRevision.id])) {
      if (inspections[id]) continue;
      apiFetch<Inspection>(`/projects/${projectId}/animation/inspect?revisionId=${encodeURIComponent(id)}`)
        .then((d) => setInspections((all) => ({ ...all, [id]: d })))
        .catch((err) => setInspections((all) => ({ ...all, [id]: { error: errorText(err) } })));
    }
  }, [projectId, revision.id, compareRevision.id, inspections]);
  const inspectionOf = (id: string) => {
    const x = inspections[id];
    return x && !("error" in x) ? x : null;
  };
  const inspection = inspectionOf(revision.id);
  const compareInspection = inspectionOf(compareRevision.id);

  const layers = useMemo(() => clipFrameLayers(projectId, revision), [projectId, revision]);
  const compareLayers = useMemo(() => clipFrameLayers(projectId, compareRevision), [projectId, compareRevision]);
  const extra = (i: Inspection | null) => [i?.raw.fileId ? mediaUrl(projectId, i.raw.fileId) : "", i?.reference?.fileId ? mediaUrl(projectId, i.reference.fileId) : ""];
  const images = useImages([...layers.flat().map((l) => l.src), ...compareLayers.flat().map((l) => l.src), ...extra(inspection), ...extra(compareInspection)]);

  const sourceFor = useCallback(
    (m: ViewMode, r: RevisionView, i: Inspection | null, l: LayerDraw[][]) => buildSource(m, r, i, l, images, projectId),
    [images, projectId],
  );
  const primary = useMemo(() => sourceFor(mode, revision, inspection, layers), [sourceFor, mode, revision, inspection, layers]);
  const secondary = useMemo(() => (compare ? sourceFor(compareMode, compareRevision, compareInspection, compareLayers) : null), [compare, sourceFor, compareMode, compareRevision, compareInspection, compareLayers]);
  const available = (m: ViewMode, r: RevisionView, i: Inspection | null, l: LayerDraw[][]) => sourceFor(m, r, i, l) !== null;

  // Fit: the larger of the panes' logical sizes must fit the pane. While fitting, zoom and pan follow it.
  const fitted = useMemo(() => {
    const sizes = [primary, secondary].filter((x): x is Source => x !== null).map((x) => [x.width * x.scale, x.height * x.scale] as Vec);
    if (sizes.length === 0 || stageSize[0] === 0) return 1;
    return fitZoom([Math.max(...sizes.map((x) => x[0])), Math.max(...sizes.map((x) => x[1]))], stageSize, 24);
  }, [primary, secondary, stageSize]);
  const zoom = autoFit ? fitted : manualZoom;
  const pan = useMemo<Vec>(() => (autoFit ? [0, 0] : manualPan), [autoFit, manualPan]);

  const measure = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!el) return;
    const update = () => setStageSize((old) => (old[0] === el.clientWidth && old[1] === el.clientHeight ? old : [el.clientWidth, el.clientHeight]));
    update();
    observer.current = new ResizeObserver(update);
    observer.current.observe(el);
  }, []);

  // One clock drives every pane: speed scales the per-frame durations, loop off plays once.
  useEffect(() => {
    if (!playing || n === 0) return;
    const scaled = durations.map((d) => d / speed);
    const playback = loop ? (clip.playback === "once" ? "loop" : clip.playback) : "once";
    const start = performance.now() - frameStartMs(scaled, frame);
    let raf = 0;
    const tick = () => {
      const i = frameAt(scaled, performance.now() - start, playback);
      setCurrent(i);
      if (!loop && i === n - 1 && performance.now() - start >= frameStartMs(scaled, n)) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // The start frame is read once when playback (re)starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, durations, speed, loop, clip.playback, n]);

  const step = useCallback((delta: number) => {
    setPlaying(false);
    setCurrent((i) => (Math.min(i, n - 1) + delta + n) % n);
  }, [n]);
  const setZoomManual = useCallback((z: number, anchor: Vec = [0, 0]) => {
    const next = clampZoom(z);
    setAutoFit(false);
    setZoom(next);
    setPan(zoomAround(pan, zoom, next, anchor));
  }, [pan, zoom]);
  const wheelZoom = useCallback((factor: number, anchor: Vec) => setZoomManual(zoom * factor, anchor), [setZoomManual, zoom]);
  const panTo = (p: Vec) => {
    setZoom(zoom);
    setAutoFit(false);
    setPan(p);
  };
  const actualSize = () => {
    setAutoFit(false);
    setZoom(1);
    setPan([0, 0]);
  };

  // Focus management, Escape and keyboard shortcuts.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();
    const body = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = body;
      previous?.focus?.();
    };
  }, []);
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  function onKeyDown(e: React.KeyboardEvent) {
    const target = e.target as HTMLElement;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) {
      if (e.key === "Escape") onClose();
      return;
    }
    if (e.key === "Escape" && !document.fullscreenElement) onClose();
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === " " && target.tagName !== "BUTTON") {
      e.preventDefault();
      setPlaying((p) => !p);
    }
    else if (e.key === "+" || e.key === "=") setZoomManual(stepZoom(zoom, 1));
    else if (e.key === "-") setZoomManual(stepZoom(zoom, -1));
    else if (e.key === "0") setAutoFit(true);
    else if (e.key === "1") actualSize();
    else if (e.key.toLowerCase() === "f") toggleFullscreen();
    else return;
    e.stopPropagation();
  }
  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => undefined);
  }

  async function download(kind: "frame" | "sheet" | "gif" | { frame: number }) {
    setBusy(typeof kind === "string" ? kind : `f${kind.frame}`);
    setError(null);
    try {
      if (kind === "gif") {
        const src = buildSource("frame", revision, inspection, layers, images, projectId)!;
        const c = document.createElement("canvas");
        c.width = src.width;
        c.height = src.height;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        const frames = clip.frames.map((f, i) => {
          ctx.clearRect(0, 0, c.width, c.height);
          src.draw(ctx, i, false);
          return { rgba: ctx.getImageData(0, 0, c.width, c.height).data, durationMs: f.durationMs };
        });
        const bytes = encodeGif(c.width, c.height, frames, clip.playback !== "once");
        saveBlob(new Blob([bytes as BlobPart], { type: "image/gif" }), downloadName(asset.name, revision.number, "preview", "gif"));
      } else if (kind === "sheet") {
        saveBlob(await canvasBlob(buildSource("sheet", revision, inspection, layers, images, projectId)!, [0]), downloadName(asset.name, revision.number, "sheet", "png"));
      } else {
        const i = kind === "frame" ? frame : kind.frame;
        saveBlob(await canvasBlob(buildSource("frame", revision, inspection, layers, images, projectId)!, [i]), downloadName(asset.name, revision.number, clip.frames[i]!.frameId, "png"));
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  const report = (revision.technicalReport ?? null) as { operation?: string; routeLabel?: TextValue; warnings?: TextValue[]; processing?: { mode?: string } } | null;
  const warnings = [...(report?.warnings ?? []), ...(inspection?.warnings ?? [])].map((w) => text(w)).filter((w, i, all) => all.indexOf(w) === i);
  const prompt = promptFor(revision);
  const processingMode = inspection?.processing?.mode ?? report?.processing?.mode;
  const rawUrl = inspection?.raw.fileId ? mediaUrl(projectId, inspection.raw.fileId) : null;
  const date = (iso: string) => new Date(iso).toLocaleString(locale);
  const modeLabel = (m: ViewMode) => v.modes[m];
  const paneLabel = (m: ViewMode, r: RevisionView) => `${v.canvas(modeLabel(m))} · r${r.number}`;
  const thumbSize = useMemo<Vec>(() => {
    const [w, h] = clip.logicalSize;
    const k = Math.min(1, 96 / Math.max(w, h));
    return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
  }, [clip.logicalSize]);
  return (
    <div className="viewer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={root} className="viewer" role="dialog" aria-modal="true" aria-label={v.title(asset.name, revision.number)} onKeyDown={onKeyDown}>
        <header className="viewer-head">
          <h2>
            {asset.name} <span className="muted">r{revision.number}</span>{" "}
            <span className={`badge state-${revision.status}`}>{labelOf(c.revisionStatus, revision.status)}</span>
          </h2>
          <div className="viewer-head-actions">
            <button type="button" className="secondary" onClick={toggleFullscreen} aria-pressed={fullscreen}>
              {fullscreen ? v.exitFullscreen : v.fullscreen}
            </button>
            <button ref={closeButton} type="button" className="secondary" onClick={onClose} aria-label={v.close}>
              ✕
            </button>
          </div>
        </header>

        <div className="viewer-toolbar small" role="toolbar" aria-label={v.view}>
          <label>
            {v.view}
            <select value={mode} onChange={(e) => (setMode(e.target.value as ViewMode), setAutoFit(true))}>
              {MODES.map((m) => (
                <option key={m} value={m} disabled={!available(m, revision, inspection, layers)}>
                  {modeLabel(m)}
                  {available(m, revision, inspection, layers) ? "" : ` (${v.unavailable})`}
                </option>
              ))}
            </select>
          </label>
          <label className="viewer-check">
            <input type="checkbox" checked={compare} onChange={(e) => (setCompare(e.target.checked), setAutoFit(true))} /> {v.compare}
          </label>
          {compare && (
            <>
              <label>
                {v.compareWith}
                <select value={compareMode} onChange={(e) => (setCompareMode(e.target.value as ViewMode), setAutoFit(true))}>
                  {MODES.map((m) => (
                    <option key={m} value={m}>
                      {modeLabel(m)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {v.compareRevision}
                <select value={compareRevision.id} onChange={(e) => (setCompareId(e.target.value), setAutoFit(true))}>
                  {sorted.map((r) => (
                    <option key={r.id} value={r.id}>
                      r{r.number} · {labelOf(c.revisionStatus, r.status)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <span className="viewer-sep" />
          <div className="viewer-zoom" role="group" aria-label={v.zoom}>
            <button type="button" className="secondary icon-button" aria-label={v.zoomOut} title={v.zoomOut} onClick={() => setZoomManual(stepZoom(zoom, -1))}>−</button>
            <input type="range" aria-label={v.zoom} min={-3} max={6} step={0.01} value={Math.log2(zoom)} onChange={(e) => setZoomManual(2 ** Number(e.target.value))} />
            <button type="button" className="secondary icon-button" aria-label={v.zoomIn} title={v.zoomIn} onClick={() => setZoomManual(stepZoom(zoom, 1))}>+</button>
            <output className="viewer-zoom-value" aria-live="polite">{v.zoomValue(zoom >= 1 ? String(Math.round(zoom * 100) / 100) : zoom.toFixed(2))}</output>
            <button type="button" className="secondary" aria-pressed={autoFit} onClick={() => setAutoFit(true)}>{v.fit}</button>
            <button type="button" className="secondary" onClick={actualSize}>{v.actual}</button>
          </div>
          <span className="viewer-sep" />
          <label>
            {v.background}
            <select value={bg} onChange={(e) => setBg(e.target.value as Bg)}>
              {(["checker", "black", "white", "custom"] as const).map((b) => (
                <option key={b} value={b}>{v.backgrounds[b]}</option>
              ))}
            </select>
          </label>
          {bg === "custom" && <input type="color" aria-label={v.customColour} value={custom} onChange={(e) => setCustom(e.target.value)} />}
          <label title={v.filterNote}>
            {v.filtering}
            <select value={smooth ? "smooth" : "nearest"} onChange={(e) => setSmooth(e.target.value === "smooth")}>
              <option value="nearest">{v.filters.nearest}</option>
              <option value="smooth">{v.filters.smooth}</option>
            </select>
          </label>
          <fieldset className="viewer-overlays">
            <legend className="sr-only">{v.overlays}</legend>
            {(["pivot", "bbox", "onion"] as const).map((k) => (
              <label key={k} className="viewer-check">
                <input type="checkbox" checked={overlays[k]} onChange={(e) => setOverlays((o) => ({ ...o, [k]: e.target.checked }))} /> {v[k]}
              </label>
            ))}
          </fieldset>
        </div>

        <div className="viewer-body">
          <div className={`viewer-stage ${compare ? "split" : ""}`}>
            <Pane
              label={paneLabel(mode, revision)}
              source={primary}
              frame={frame}
              zoom={zoom}
              pan={pan}
              smooth={smooth}
              bg={bg}
              custom={custom}
              overlays={overlays}
              loading={!inspections[revision.id]}
              loadingText={v.loading}
              unavailable={v.unavailable}
              onPan={panTo}
              onWheelZoom={wheelZoom}
              measureRef={measure}
            />
            {compare && (
              <Pane
                label={paneLabel(compareMode, compareRevision)}
                source={secondary}
                frame={Math.min(frame, (compareRevision.payload as ClipPayload).frames.length - 1)}
                zoom={zoom}
                pan={pan}
                smooth={smooth}
                bg={bg}
                custom={custom}
                overlays={overlays}
                loading={!inspections[compareRevision.id]}
                loadingText={v.loading}
                unavailable={v.unavailable}
                onPan={panTo}
                onWheelZoom={wheelZoom}
              />
            )}
          </div>

          <aside className="viewer-inspector small" aria-label={v.inspector}>
            <details open>
              <summary>{v.metadata}</summary>
              <dl className="inspector-dl">
                <dt>{v.facts.revision}</dt>
                <dd>r{revision.number} · {labelOf(c.revisionStatus, revision.status)}{asset.approvedRevisionId === revision.id ? ` · ${c.revisionStatus.active}` : ""}</dd>
                <dt>{v.facts.created}</dt>
                <dd><time dateTime={revision.createdAt}>{date(revision.createdAt)}</time></dd>
                <dt>{v.facts.origin}</dt>
                <dd>{revision.origin}</dd>
                {report?.operation && (<><dt>{v.facts.operation}</dt><dd>{report.operation}</dd></>)}
                {report?.routeLabel && (<><dt>{v.facts.route}</dt><dd>{text(report.routeLabel)}</dd></>)}
                {processingMode && (<><dt>{v.facts.processing}</dt><dd>{(am.processing.modes as Record<string, string>)[processingMode] ?? processingMode}</dd></>)}
                <dt>{v.facts.size}</dt>
                <dd>{clip.logicalSize.join("×")} px</dd>
                <dt>{v.facts.frames}</dt>
                <dd>{n}</dd>
                <dt>{v.facts.duration}</dt>
                <dd>{durations.reduce((a, b) => a + b, 0)} ms</dd>
                <dt>{v.facts.playback}</dt>
                <dd>{(am.shared.playback as Record<string, string>)[clip.playback] ?? clip.playback}</dd>
                <dt>{v.facts.pivot}</dt>
                <dd>{clip.pivot.join(", ")}</dd>
                {inspection?.raw.size && (<><dt>{v.facts.rawSize}</dt><dd>{inspection.raw.size.join("×")} px</dd></>)}
                {prompt && (<><dt>{v.facts.job}</dt><dd><code>{prompt.jobId}</code></dd></>)}
              </dl>
            </details>
            <details open>
              <summary>{v.prompt}</summary>
              {prompt?.brief ? <p className="viewer-prompt">{prompt.brief}</p> : <p className="muted">{v.noPrompt}</p>}
              {prompt?.compiled && (
                <details>
                  <summary>{v.compiledPrompt}</summary>
                  <p className="viewer-prompt">{prompt.compiled}</p>
                </details>
              )}
            </details>
            <details open={warnings.length > 0}>
              <summary>{v.warnings} ({warnings.length})</summary>
              {warnings.length === 0 ? <p className="muted">{v.noWarnings}</p> : warnings.map((w, i) => <p key={i} className="banner banner-warn">{w}</p>)}
            </details>
            <details open>
              <summary>{v.history}</summary>
              <ol className="list viewer-history">
                {sorted.map((r) => (
                  <li key={r.id} aria-current={r.id === revision.id ? "true" : undefined}>
                    <button type="button" className={r.id === revision.id ? "" : "secondary"} onClick={() => (setShownId(r.id), setCurrent(0), setAutoFit(true))} aria-label={v.showRevision(r.number)}>
                      r{r.number}
                    </button>{" "}
                    <span className={`badge state-${r.status}`}>{labelOf(c.revisionStatus, r.status)}</span>{" "}
                    <time dateTime={r.createdAt} className="muted">{date(r.createdAt)}</time>
                    {" · "}
                    {(r.technicalReport as { operation?: string } | null)?.operation ?? r.origin}
                    {r.id === revision.id ? ` · ${v.showing}` : ""}
                  </li>
                ))}
              </ol>
            </details>
            <details open>
              <summary>{v.downloads}</summary>
              <ul className="list viewer-downloads">
                {rawUrl && (
                  <li><a className="button secondary" href={rawUrl} download={downloadName(asset.name, revision.number, "raw", "png")}>{v.downloadRaw}</a></li>
                )}
                <li>
                  {inspection?.strip.fileId ? (
                    <a className="button secondary" href={mediaUrl(projectId, inspection.strip.fileId)} download={downloadName(asset.name, revision.number, "sheet", "png")}>{v.downloadSheet}</a>
                  ) : (
                    <button type="button" className="secondary" disabled={busy !== null} onClick={() => download("sheet")}>{v.downloadSheet}</button>
                  )}
                </li>
                <li><button type="button" className="secondary" disabled={busy !== null} onClick={() => download("frame")}>{v.downloadFrame}</button></li>
                <li><button type="button" className="secondary" disabled={busy !== null} onClick={() => download("gif")}>{busy === "gif" ? v.preparing : v.downloadGif}</button></li>
              </ul>
              <details>
                <summary>{v.downloadFrames}</summary>
                <ul className="list viewer-frame-downloads">
                  {clip.frames.map((f, i) => (
                    <li key={f.frameId}><button type="button" className="secondary" disabled={busy !== null} onClick={() => download({ frame: i })}>{f.frameId}.png</button></li>
                  ))}
                </ul>
              </details>
              <p className="muted">{v.gifNote}</p>
              {error && <p className="error" role="alert">{error}</p>}
            </details>
          </aside>
        </div>

        <div className="viewer-transport small" role="group" aria-label={v.transport}>
          <button type="button" className="secondary icon-button" aria-label={v.first} title={v.first} onClick={() => (setPlaying(false), setCurrent(0))}>⏮</button>
          <button type="button" className="secondary icon-button" aria-label={v.previous} title={v.previous} onClick={() => step(-1)}>◀</button>
          <button type="button" className="viewer-play" onClick={() => setPlaying((p) => !p)}>{playing ? v.pause : v.play}</button>
          <button type="button" className="secondary icon-button" aria-label={v.next} title={v.next} onClick={() => step(1)}>▶</button>
          <button type="button" className="secondary icon-button" aria-label={v.last} title={v.last} onClick={() => (setPlaying(false), setCurrent(n - 1))}>⏭</button>
          <span className="viewer-readout" aria-live="off">{v.frameOf(frame + 1, n, clip.frames[frame]!.frameId, durations[frame]!)}</span>
          <label>
            {v.speed}
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
            </select>
          </label>
          <label className="viewer-check">
            <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> {v.loop}
          </label>
          <span className="muted viewer-hint">{v.panHint}</span>
        </div>
        <ol className="viewer-timeline" aria-label={v.timeline}>
          {clip.frames.map((f, i) => (
            <li key={f.frameId}>
              <button type="button" className="viewer-frame" aria-pressed={i === frame} aria-label={v.frameButton(f.frameId, f.durationMs)} onClick={() => (setPlaying(false), setCurrent(i))}>
                <FrameThumb layers={layers[i]!} images={images} size={clip.logicalSize as Vec} display={thumbSize} />
                <span>{f.frameId} · {f.durationMs} ms</span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
