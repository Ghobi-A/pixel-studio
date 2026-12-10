import { createHash } from "node:crypto";
import { readPngInfo } from "@/lib/media/png";
import { sourceFailure } from "./repository-source";

export const SOURCE_SHEET = "source-sheet";
export const SOURCE_METADATA = "source-metadata";
export const MAX_SOURCE_PNG = 32 * 1024 * 1024;
export const MAX_SOURCE_JSON = 256 * 1024;

export function pngSize(bytes: Uint8Array): [number, number] {
  const png = readPngInfo(bytes);
  if (!png || png.width < 1 || png.height < 1 || png.width > 8192 || png.height > 8192 ||
    png.width * png.height > 16_777_216 || png.bitDepth > 8) {
    throw sourceFailure("Use an 8-bit PNG within 8192 pixels per axis and 16 megapixels.", "Use um PNG de 8 bits de até 8192 pixels por eixo e 16 megapixels.");
  }
  return [png.width, png.height];
}

export function attachmentPath(revisionId: string, key: typeof SOURCE_SHEET | typeof SOURCE_METADATA) {
  const id = createHash("sha256").update(revisionId).digest("hex");
  return `repository-sources/${id}/${key === SOURCE_SHEET ? "sheet.png" : "sheet.json"}`;
}
