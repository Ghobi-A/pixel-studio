/**
 * Minimal animated GIF89a encoder for *preview downloads* of a clip. It keeps
 * exact colours when a clip uses ≤255 of them (typical for pixel art); larger
 * palettes are reduced by dropping low channel bits, which is acceptable for a
 * preview and never touches the stored or exported artwork. Pixels with
 * alpha < 128 become fully transparent (GIF has no partial alpha). Frame
 * delays are rounded to GIF's 10 ms resolution (minimum 20 ms, as most
 * players clamp shorter delays).
 */

export interface GifFrame {
  rgba: ArrayLike<number>;
  durationMs: number;
}

const TRANSPARENT = 0;

function buildPalette(frames: GifFrame[], pixels: number): { palette: number[]; index: (r: number, g: number, b: number) => number } {
  // Drop low bits until the colours fit; at 6 dropped bits there are at most 64, so this always ends.
  for (let shift = 0; ; shift++) {
    const mask = (0xff << shift) & 0xff;
    const colours = new Map<number, number>();
    let overflow = false;
    for (const f of frames) {
      for (let p = 0; p < pixels && !overflow; p++) {
        if (f.rgba[p * 4 + 3]! < 128) continue;
        const key = ((f.rgba[p * 4]! & mask) << 16) | ((f.rgba[p * 4 + 1]! & mask) << 8) | (f.rgba[p * 4 + 2]! & mask);
        if (!colours.has(key)) {
          if (colours.size >= 255) overflow = true;
          else colours.set(key, colours.size + 1);
        }
      }
    }
    if (overflow) continue;
    const palette = [0, 0, 0];
    for (const key of colours.keys()) palette.push((key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff);
    return { palette, index: (r, g, b) => colours.get(((r & mask) << 16) | ((g & mask) << 8) | (b & mask))! };
  }
}

function lzw(indices: Uint8Array, minCodeSize: number, out: number[]): void {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = eoi + 1;
  let table = new Map<number, number>();
  let bitBuf = 0;
  let bitCount = 0;
  const bytes: number[] = [];
  const emit = (code: number) => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };
  emit(clear);
  let cur = indices[0]!;
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i]!;
    const key = cur * 256 + k;
    const found = table.get(key);
    if (found !== undefined) {
      cur = found;
      continue;
    }
    emit(cur);
    if (next === 4096) {
      emit(clear);
      next = eoi + 1;
      codeSize = minCodeSize + 1;
      table = new Map();
    } else {
      if (next >= 1 << codeSize) codeSize++;
      table.set(key, next++);
    }
    cur = k;
  }
  emit(cur);
  emit(eoi);
  if (bitCount > 0) bytes.push(bitBuf & 0xff);
  out.push(minCodeSize);
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
}

export function encodeGif(width: number, height: number, frames: GifFrame[], loop: boolean): Uint8Array {
  if (frames.length === 0 || width < 1 || height < 1 || width > 0xffff || height > 0xffff) throw new RangeError("invalid GIF size");
  const pixels = width * height;
  const { palette, index } = buildPalette(frames, pixels);
  let sizeBits = 1;
  while (1 << sizeBits < palette.length / 3) sizeBits++;
  const tableSize = 1 << sizeBits;
  const out: number[] = [];
  const u16 = (n: number) => out.push(n & 0xff, (n >> 8) & 0xff);
  for (const c of "GIF89a") out.push(c.charCodeAt(0));
  u16(width);
  u16(height);
  out.push(0x80 | (7 << 4) | (sizeBits - 1), 0, 0);
  for (let i = 0; i < tableSize * 3; i++) out.push(palette[i] ?? 0);
  if (loop) {
    out.push(0x21, 0xff, 0x0b);
    for (const c of "NETSCAPE2.0") out.push(c.charCodeAt(0));
    out.push(0x03, 0x01);
    u16(0);
    out.push(0);
  }
  for (const f of frames) {
    out.push(0x21, 0xf9, 0x04, (2 << 2) | 1);
    u16(Math.max(2, Math.round(f.durationMs / 10)));
    out.push(TRANSPARENT, 0);
    out.push(0x2c);
    u16(0);
    u16(0);
    u16(width);
    u16(height);
    out.push(0);
    const idx = new Uint8Array(pixels);
    for (let p = 0; p < pixels; p++) {
      idx[p] = f.rgba[p * 4 + 3]! < 128 ? TRANSPARENT : index(f.rgba[p * 4]!, f.rgba[p * 4 + 1]!, f.rgba[p * 4 + 2]!);
    }
    lzw(idx, Math.max(2, sizeBits), out);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}
