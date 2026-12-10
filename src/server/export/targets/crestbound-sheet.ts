import type { ClipPayload } from "@/contracts";
import { createImage, readPngInfo } from "@/lib/media/png";
import { decodePng, encodePngDeflate } from "../../equipment/png";

/** Crestbound's sprite player accepts side-facing, fixed-rate, flat sheets. */
export function crestboundSheet(clip: ClipPayload, raster: (fileId: string) => Uint8Array, anchor: readonly [number, number] = clip.pivot) {
  if (clip.direction !== "E" && clip.direction !== "W" || clip.playback === "ping_pong" || clip.events.length) return;
  const [width, height] = clip.logicalSize;
  const columns = Math.min(clip.frames.length, 8, Math.floor(4096 / width));
  if (columns < 1) return;
  const rows = Math.ceil(clip.frames.length / columns);
  if (rows * height > 4096) return;
  const totalMs = clip.frames.reduce((total, frame) => total + frame.durationMs, 0);
  let elapsed = 0;
  const layers = [];
  for (const [index, frame] of clip.frames.entries()) {
    const layer = frame.layers[0]!;
    elapsed += frame.durationMs;
    if (frame.layers.length !== 1 || frame.sockets.length || frame.rootOffset.some(Boolean) ||
      layer.offset.some(Boolean) || layer.rect[0] || layer.rect[1] || layer.rect[2] !== width || layer.rect[3] !== height ||
      elapsed !== Math.round(totalMs * (index + 1) / clip.frames.length)) return;
    const bytes = raster(layer.fileId);
    const info = readPngInfo(bytes);
    if (!info || info.width !== width || info.height !== height || info.bitDepth !== 8 || info.interlaced) return;
    layers.push(bytes);
  }

  const sheet = createImage(columns * width, rows * height);
  for (const [index, bytes] of layers.entries()) {
    const frame = decodePng(bytes, (width * 4 + 1) * height);
    const x = (index % columns) * width;
    const y = Math.floor(index / columns) * height;
    for (let row = 0; row < height; row++) {
      sheet.data.set(frame.data.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * sheet.width + x) * 4);
    }
  }
  return {
    png: encodePngDeflate(sheet),
    metadata: {
      frame_width: width, frame_height: height, columns, frame_count: clip.frames.length,
      anchor: [...anchor], native_facing: clip.direction === "E" ? "right" : "left",
      states: { [clip.action]: { start: 0, count: clip.frames.length, fps: 1000 * clip.frames.length / totalMs, loop: clip.playback === "loop" } },
    },
  };
}
