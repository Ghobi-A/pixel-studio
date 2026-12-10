import { describe, expect, it } from "vitest";
import { encodeGif } from "./gif";

/** Independent GIF decoder for the test: global palette, LZW, GCE delays, loop extension. */
function decodeGif(bytes: Uint8Array) {
  let p = 0;
  const u8 = () => bytes[p++]!;
  const u16 = () => u8() | (u8() << 8);
  const sig = String.fromCharCode(...bytes.slice(0, 6));
  p = 6;
  const width = u16();
  const height = u16();
  const packed = u8();
  p += 2;
  const tableSize = 1 << ((packed & 7) + 1);
  const palette: number[][] = [];
  for (let i = 0; i < tableSize; i++) palette.push([u8(), u8(), u8()]);
  const frames: { delayCs: number; transparent: number | null; rgba: number[] }[] = [];
  let loop = false;
  let delay = 0;
  let transparent: number | null = null;
  for (;;) {
    const b = u8();
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = u8();
      if (label === 0xf9) {
        u8();
        const flags = u8();
        delay = u16();
        const t = u8();
        transparent = flags & 1 ? t : null;
        u8();
      } else {
        const len = u8();
        const ident = String.fromCharCode(...bytes.slice(p, p + len));
        p += len;
        if (ident === "NETSCAPE2.0") loop = true;
        for (let n = u8(); n; n = u8()) p += n;
      }
      continue;
    }
    expect(b).toBe(0x2c);
    p += 8;
    u8();
    const min = u8();
    const data: number[] = [];
    for (let n = u8(); n; n = u8()) {
      data.push(...bytes.slice(p, p + n));
      p += n;
    }
    const clear = 1 << min;
    const eoi = clear + 1;
    let size = min + 1;
    let dict: number[][] = [];
    const reset = () => {
      dict = [];
      for (let i = 0; i < clear; i++) dict[i] = [i];
      dict[clear] = [];
      dict[eoi] = [];
      size = min + 1;
    };
    reset();
    let bit = 0;
    const read = () => {
      let code = 0;
      for (let i = 0; i < size; i++, bit++) code |= ((data[bit >> 3]! >> (bit & 7)) & 1) << i;
      return code;
    };
    const out: number[] = [];
    let prev: number[] | null = null;
    for (;;) {
      const code = read();
      if (code === clear) {
        reset();
        prev = null;
        continue;
      }
      if (code === eoi) break;
      let entry: number[];
      if (code < dict.length) entry = dict[code]!;
      else entry = [...prev!, prev![0]!];
      out.push(...entry);
      if (prev) {
        dict.push([...prev, entry[0]!]);
        if (dict.length === 1 << size && size < 12) size++;
      }
      prev = entry;
    }
    const rgba: number[] = [];
    for (const i of out.slice(0, width * height)) rgba.push(...(i === transparent ? [0, 0, 0, 0] : [...palette[i]!, 255]));
    frames.push({ delayCs: delay, transparent, rgba });
  }
  return { sig, width, height, loop, frames };
}

function solid(w: number, h: number, fn: (x: number, y: number) => [number, number, number, number]): number[] {
  const out: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.push(...fn(x, y));
  return out;
}

describe("encodeGif", () => {
  it("round-trips exact pixels, transparency, delays and looping", () => {
    const a = solid(3, 2, (x, y) => (x === 0 ? [0, 0, 0, 0] : [255, y * 100, 10, 255]));
    const b = solid(3, 2, (x) => (x === 2 ? [0, 0, 0, 0] : [12, 34, 56, 255]));
    const gif = decodeGif(encodeGif(3, 2, [{ rgba: a, durationMs: 80 }, { rgba: b, durationMs: 125 }], true));
    expect(gif.sig).toBe("GIF89a");
    expect([gif.width, gif.height, gif.loop]).toEqual([3, 2, true]);
    expect(gif.frames.map((f) => f.delayCs)).toEqual([8, 13]);
    expect(gif.frames[0]!.rgba).toEqual(a.map((v, i) => (a[i - (i % 4) + 3] === 0 ? 0 : v)));
    expect(gif.frames[1]!.rgba).toEqual(b.map((v, i) => (b[i - (i % 4) + 3] === 0 ? 0 : v)));
  });

  it("plays once without the loop extension and clamps very short delays", () => {
    const f = solid(1, 1, () => [1, 2, 3, 255]);
    const gif = decodeGif(encodeGif(1, 1, [{ rgba: f, durationMs: 5 }], false));
    expect(gif.loop).toBe(false);
    expect(gif.frames[0]!.delayCs).toBe(2);
    expect(gif.frames[0]!.rgba).toEqual([1, 2, 3, 255]);
  });

  it("keeps large many-colour frames decodable", () => {
    const w = 96;
    const h = 64;
    const f = solid(w, h, (x, y) => [(x * 7 + y * 13) % 250, 0, 9, 255]);
    const gif = decodeGif(encodeGif(w, h, [{ rgba: f, durationMs: 100 }], true));
    expect(gif.frames[0]!.rgba).toEqual(f);
  });

  it("reduces palettes over 255 colours instead of failing", () => {
    const f = solid(32, 32, (x, y) => [x * 8, y * 8, 128, 255]);
    const gif = decodeGif(encodeGif(32, 32, [{ rgba: f, durationMs: 100 }], true));
    expect(gif.frames[0]!.rgba).toHaveLength(32 * 32 * 4);
    // Every pixel stays opaque and close to its source colour.
    for (let i = 0; i < f.length; i += 4) {
      expect(gif.frames[0]!.rgba[i + 3]).toBe(255);
      expect(Math.abs(gif.frames[0]!.rgba[i]! - f[i]!)).toBeLessThan(32);
    }
  });

  it("rejects empty input", () => {
    expect(() => encodeGif(1, 1, [], true)).toThrow(RangeError);
    expect(() => encodeGif(0, 1, [{ rgba: [], durationMs: 1 }], true)).toThrow(RangeError);
  });
});
