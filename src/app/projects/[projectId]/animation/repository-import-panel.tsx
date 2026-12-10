"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/app/client/api";
import type { Direction } from "@/contracts";
import { useMessages, useText } from "@/i18n/client";
import type { LocalizedText } from "@/i18n/locales";
import { repositoryMessages } from "@/i18n/messages/repository";
import { errorText } from "./shared";

type Source = { kind: "directory" | "git" | "github"; location: string; directory: string; branch: string };
type Grid = { frame_width: number; frame_height: number; columns: number; frame_count: number; anchor: [number, number]; direction: Direction; fps: number };
type Sheet = { path: string; metadata: boolean; status: "new" | "modified" | "unchanged" | "invalid"; digest?: string; grid?: number[]; manual?: Grid; animations?: { name: string }[]; message?: LocalizedText };
type Preview = { sheets: Sheet[]; removed: string[]; branch?: string; commit?: string };

const initialGrid: Grid = { frame_width: 32, frame_height: 32, columns: 1, frame_count: 1, anchor: [0, 0], direction: "E", fps: 12 };

export function RepositoryImportPanel({ projectId, onChanged }: { projectId: string; onChanged: () => void }) {
  const t = useMessages(repositoryMessages);
  const pick = useText();
  const api = `/projects/${projectId}/library/repository`;
  const [source, setSource] = useState<Source>({ kind: "directory", location: "", directory: "", branch: "" });
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState<Record<string, Grid>>({});
  const [active, setActive] = useState<string>();
  const [image, setImage] = useState<string>();
  const [imageSize, setImageSize] = useState<[number, number]>([1, 1]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const activeSheet = preview?.sheets.find((sheet) => sheet.path === active);
  const grid = active ? manual[active] ?? activeSheet?.manual ?? initialGrid : initialGrid;

  useEffect(() => () => { if (image) URL.revokeObjectURL(image); }, [image]);

  function updateSource(patch: Partial<Source>) {
    setSource({ ...source, ...patch });
    setPreview(undefined);
    setActive(undefined);
    setImage(undefined);
    setSelected([]);
    setManual({});
    setErrors([]);
    setProgress("");
  }

  async function scan(grids = manual) {
    const result = await apiFetch<Preview>(api, { method: "POST", json: {
      action: "preview", source, sheets: Object.entries(grids).map(([path, manual]) => ({ path, manual })),
    } });
    setPreview(result);
    setSelected(result.sheets.filter((sheet) => sheet.digest && sheet.status !== "unchanged").map((sheet) => sheet.path));
  }

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setErrors([]);
    setProgress("");
    try {
      await operation();
    } catch (error) {
      setErrors([errorText(error)]);
    } finally {
      setBusy(false);
    }
  }

  async function showSheet(path: string) {
    setActive(path);
    setImage(undefined);
    const response = await fetch(`/api/v1${api}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "image", source, path }),
    });
    if (!response.ok) throw new Error((await response.json()).message);
    setImage(URL.createObjectURL(await response.blob()));
  }

  async function importSelected() {
    const pending = preview?.sheets.filter((sheet) => sheet.digest && selected.includes(sheet.path)) ?? [];
    const failures: string[] = [];
    for (const [index, sheet] of pending.entries()) {
      setProgress(`${index + 1}/${pending.length} · ${sheet.path}`);
      try {
        await apiFetch(api, { method: "POST", json: {
          action: "import", source, sheet: { path: sheet.path, digest: sheet.digest, manual: sheet.manual },
        } });
      } catch (error) {
        failures.push(`${sheet.path} · ${errorText(error)}`);
      }
    }
    setProgress(t.progress(pending.length - failures.length, pending.length));
    setErrors(failures);
    onChanged();
    await scan().catch((error: unknown) => setErrors([...failures, errorText(error)]));
  }

  return (
    <section>
      <h2>{t.heading}</h2>
      <fieldset disabled={busy}>
        <div className="row">
          <label>{t.source}<select value={source.kind} onChange={(event) => updateSource({ kind: event.target.value as Source["kind"] })}>
            <option value="directory">{t.directory}</option>
            <option value="git">{t.git}</option>
            <option value="github">{t.github}</option>
          </select></label>
          <label>{source.kind === "github" ? t.url : t.location}<input value={source.location} onChange={(event) => updateSource({ location: event.target.value })} /></label>
          <label>{t.assets}<input value={source.directory} onChange={(event) => updateSource({ directory: event.target.value })} /></label>
          {source.kind !== "directory" && <label>{t.branch}<input value={source.branch} onChange={(event) => updateSource({ branch: event.target.value })} /></label>}
          <button type="button" disabled={!source.location} onClick={() => void run(scan)}>{preview ? t.refresh : t.preview}</button>
        </div>
        {preview && <>
          {preview.commit && <p className="small muted">{[preview.branch, preview.commit].filter(Boolean).join(" · ")}</p>}
          {preview.sheets.length === 0 && <p>{t.empty}</p>}
          <ul>{preview.sheets.map((sheet) => <li key={sheet.path}>
            <label><input type="checkbox" disabled={!sheet.digest || sheet.status === "unchanged"} checked={selected.includes(sheet.path)}
              onChange={(event) => setSelected(event.target.checked ? [...selected, sheet.path] : selected.filter((path) => path !== sheet.path))} /> {sheet.path}</label>
            {" · "}{sheet.status === "invalid" ? pick(sheet.message) : t[sheet.status]}
            {sheet.grid && ` · ${sheet.grid.join(" × ")} · ${sheet.animations?.map((animation) => animation.name).join(", ")}`}
            {" "}<button type="button" className="secondary" onClick={() => void run(() => showSheet(sheet.path))}>{t.view}</button>
          </li>)}</ul>
          {preview.removed.length > 0 && <p>{t.missing} · {preview.removed.join(", ")}</p>}
          {activeSheet && <div>
            {image && <div className="bg-checker" style={{ position: "relative", width: "fit-content", maxWidth: "100%" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="pixel" alt={activeSheet.path} src={image} style={{ display: "block", maxWidth: "100%" }}
                onLoad={(event) => setImageSize([event.currentTarget.naturalWidth, event.currentTarget.naturalHeight])} />
              <div aria-hidden style={{ position: "absolute", inset: 0, pointerEvents: "none",
                backgroundImage: "linear-gradient(to right, #9998 1px, transparent 1px), linear-gradient(to bottom, #9998 1px, transparent 1px)",
                backgroundSize: `${100 * Math.max(1, activeSheet.metadata ? activeSheet.grid?.[0] ?? imageSize[0] : grid.frame_width) / imageSize[0]}% ${100 * Math.max(1, activeSheet.metadata ? activeSheet.grid?.[1] ?? imageSize[1] : grid.frame_height) / imageSize[1]}%` }} />
            </div>}
            {!activeSheet.metadata && <div className="row">
              {(["frame_width", "frame_height", "columns", "frame_count", "fps"] as const).map((field, index) => <label key={field}>
                {[t.width, t.height, t.columns, t.frames, "FPS"][index]}
                <input type="number" min={1} value={grid[field]} onChange={(event) => setManual({ ...manual, [activeSheet.path]: { ...grid, [field]: Number(event.target.value) } })} />
              </label>)}
              {grid.anchor.map((value, index) => <label key={index}>{t.anchor} {index === 0 ? "X" : "Y"}
                <input type="number" min={0} value={value} onChange={(event) => {
                  const anchor: Grid["anchor"] = [...grid.anchor];
                  anchor[index] = Number(event.target.value);
                  setManual({ ...manual, [activeSheet.path]: { ...grid, anchor } });
                }} />
              </label>)}
              <label>{t.facing}<select value={grid.direction} onChange={(event) => setManual({ ...manual, [activeSheet.path]: { ...grid, direction: event.target.value as Direction } })}>
                {["N", "NE", "E", "SE", "S", "SW", "W", "NW"].map((direction) => <option key={direction}>{direction}</option>)}
              </select></label>
              <button type="button" onClick={() => {
                const grids = { ...manual, [activeSheet.path]: grid };
                setManual(grids);
                void run(() => scan(grids));
              }}>{t.validate}</button>
            </div>}
          </div>}
          <button type="button" disabled={!selected.length} onClick={() => void run(importSelected)}>{t.import(selected.length)}</button>
        </>}
      </fieldset>
      <p role="status">{progress || (busy ? t.reading : "")}</p>
      {errors.length > 0 && <ul role="alert">{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
    </section>
  );
}
