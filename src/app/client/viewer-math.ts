/**
 * Pure geometry for the artwork viewer: fitting, zoom steps, zooming around a
 * point and alpha bounding boxes. Display-only — nothing here touches the
 * stored pixels.
 */

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 64;
/** Zoom ladder used by the +/− buttons and keyboard shortcuts. */
export const ZOOM_STEPS = [0.05, 0.1, 0.125, 0.25, 0.33, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64];

export type Vec = [number, number];

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/**
 * Largest zoom at which `content` fits inside `viewport` (minus padding on each side).
 * At 1× and above the zoom snaps down to a whole number, so nearest-neighbour previews
 * keep every source pixel the same size; below 1× it is the exact ratio.
 */
export function fitZoom(content: Vec, viewport: Vec, padding = 16): number {
  const [cw, ch] = content;
  const vw = Math.max(1, viewport[0] - padding * 2);
  const vh = Math.max(1, viewport[1] - padding * 2);
  if (cw <= 0 || ch <= 0) return 1;
  const ratio = Math.min(vw / cw, vh / ch);
  return clampZoom(ratio >= 1 ? Math.floor(ratio) : ratio);
}

/** Next zoom on the ladder in `direction` (+1 in, −1 out) from `zoom`. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((z) => z > zoom + 1e-9) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((z) => z < zoom - 1e-9) ?? MIN_ZOOM;
}

/**
 * New pan so that `anchor` (viewport coordinates relative to its centre) stays over
 * the same artwork point when zooming from `zoom` to `next`.
 */
export function zoomAround(pan: Vec, zoom: number, next: number, anchor: Vec): Vec {
  const k = next / zoom;
  return [anchor[0] - (anchor[0] - pan[0]) * k, anchor[1] - (anchor[1] - pan[1]) * k];
}

/** Tight box `[x, y, w, h]` around pixels whose alpha exceeds `threshold`, or `null` when empty. */
export function alphaBounds(rgba: ArrayLike<number>, width: number, height: number, threshold = 0): [number, number, number, number] | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3]! > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : [minX, minY, maxX - minX + 1, maxY - minY + 1];
}

/** Elapsed playback time (ms at 1× speed) at which frame `index` starts. */
export function frameStartMs(durations: number[], index: number): number {
  let t = 0;
  for (let i = 0; i < index && i < durations.length; i++) t += durations[i]!;
  return t;
}

/** A file-system-safe download name such as `kai-warrior-idle-r2-sheet.png`. */
export function downloadName(assetName: string, revisionNumber: number, suffix: string, ext: string): string {
  const slug = assetName
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "artwork";
  return `${slug}-r${revisionNumber}${suffix ? `-${suffix}` : ""}.${ext}`;
}
