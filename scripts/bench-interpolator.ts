/**
 * Leave-one-out interpolation benchmark on a real clip. For every interior frame i, synthesise it from
 * frames i-1 and i+1 (t = 0.5) and compare with the real frame:
 *   - difference: frameDifference over the covered area (0 = identical)
 *   - newColours: opaque colours absent from both keys (palette / identity drift)
 *   - partialAlpha: pixels with 0 < alpha < 255 that neither key had at that spot
 *   - ms: wall time per synthesised frame
 * Engines: shift and blend always; rife when PIXEL_STUDIO_RIFE_CMD is set (e.g. rife-ncnn-vulkan).
 *
 * Usage (offline, read-only; never calls a provider):
 *   PIXEL_STUDIO_DATA_DIR=<copy> npx tsx scripts/bench-interpolator.ts <projectId> <clipRevisionId>
 */
import { analyzeFrames, frameDifference, inbetween } from "@/domain/animation/frame-ops";
import { loadClipPixels } from "@/server/animation/frame-tools";
import { interpolatorCommand, runInterpolator } from "@/server/animation/interpolator";
import { openStudio } from "@/server/studio";

const [projectId, revisionId] = process.argv.slice(2);
if (!projectId || !revisionId) {
  console.error("usage: bench-interpolator.ts <projectId> <clipRevisionId>");
  process.exit(2);
}
const studio = openStudio();
const loaded = await loadClipPixels(studio, projectId, revisionId);
const [w, h] = loaded.payload.logicalSize;
const frames = loaded.payload.frames.map((_, i) => loaded.composed(i));
const feet = analyzeFrames(loaded.payload, frames).frames.map((f) => f.foot);
const engines: ("shift" | "blend" | "rife")[] = ["shift", "blend", ...(interpolatorCommand(process.env) ? (["rife"] as const) : [])];

function drift(out: Uint8Array, a: Uint8Array, b: Uint8Array) {
  const palette = new Set<number>();
  for (const src of [a, b]) for (let i = 0; i < src.length; i += 4) if (src[i + 3]) palette.add((src[i]! << 16) | (src[i + 1]! << 8) | src[i + 2]!);
  let newColours = 0;
  let partialAlpha = 0;
  const seen = new Set<number>();
  for (let i = 0; i < out.length; i += 4) {
    const alpha = out[i + 3]!;
    if (!alpha) continue;
    const c = (out[i]! << 16) | (out[i + 1]! << 8) | out[i + 2]!;
    if (!palette.has(c) && !seen.has(c)) {
      seen.add(c);
      newColours++;
    }
    if (alpha < 255 && a[i + 3] !== alpha && b[i + 3] !== alpha) partialAlpha++;
  }
  return { newColours, partialAlpha };
}

const rows: Record<string, unknown>[] = [];
for (const engine of engines) {
  for (let i = 1; i < frames.length - 1; i++) {
    const start = performance.now();
    const out = engine === "rife" ? await runInterpolator(frames[i - 1]!, frames[i + 1]!, w, h, 0.5) : inbetween(frames[i - 1]!, frames[i + 1]!, w, h, feet[i - 1]!, feet[i + 1]!, 0.5, engine);
    const ms = Math.round(performance.now() - start);
    rows.push({ engine, frame: loaded.payload.frames[i]!.frameId, difference: Number(frameDifference(out, frames[i]!).toFixed(3)), ...drift(out, frames[i - 1]!, frames[i + 1]!), ms });
  }
}
const summary = engines.map((engine) => {
  const r = rows.filter((x) => x.engine === engine) as { difference: number; newColours: number; partialAlpha: number; ms: number }[];
  const mean = (k: keyof (typeof r)[number]) => Number((r.reduce((s, x) => s + x[k], 0) / r.length).toFixed(3));
  return { engine, frames: r.length, meanDifference: mean("difference"), meanNewColours: mean("newColours"), meanPartialAlpha: mean("partialAlpha"), meanMs: mean("ms") };
});
console.log(JSON.stringify({ clip: revisionId, size: [w, h], rifeConfigured: engines.includes("rife"), summary, rows }, null, 2));
studio.db.close();
