import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { tx } from "@/i18n/locales";
import { DomainFailure } from "../errors";
import { decodePng, encodePngDeflate } from "../equipment/png";

/**
 * Optional learned frame interpolation (RIFE) through a local command, e.g.
 * rife-ncnn-vulkan. Configure `PIXEL_STUDIO_RIFE_CMD` with the placeholders
 * `{a}`, `{b}`, `{out}` and `{t}`:
 *
 *   C:\tools\rife\rife-ncnn-vulkan.exe -m C:\tools\rife\rife-v4.6 -0 {a} -1 {b} -o {out} -s {t}
 *
 * RIFE works on opaque RGB, so colour is sent premultiplied and alpha is
 * interpolated in a second pass, then recombined. The result is a reviewable
 * candidate; it is never the default engine.
 */

const run = promisify(execFile);

/** Splits a command line into arguments, honouring double quotes (no shell). */
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  for (let m = re.exec(command); m; m = re.exec(command)) out.push(m[1] ?? m[2]!);
  return out;
}

export function interpolatorCommand(env: Record<string, string | undefined> = process.env): string[] | null {
  const raw = env.PIXEL_STUDIO_RIFE_CMD?.trim();
  if (!raw) return null;
  const parts = splitCommand(raw);
  return parts.length > 0 && ["{a}", "{b}", "{out}"].every((p) => parts.some((x) => x.includes(p))) ? parts : null;
}

export async function runInterpolator(a: Uint8Array, b: Uint8Array, width: number, height: number, t: number, env: Record<string, string | undefined> = process.env): Promise<Uint8Array> {
  const command = interpolatorCommand(env);
  if (!command) {
    throw new DomainFailure("capability_missing", tx("Interpolação RIFE não configurada: defina PIXEL_STUDIO_RIFE_CMD com {a}, {b}, {out} e {t}", "RIFE interpolation is not configured: set PIXEL_STUDIO_RIFE_CMD with {a}, {b}, {out} and {t}"), { engine: "rife" });
  }
  const dir = await mkdtemp(path.join(tmpdir(), "pixel-studio-rife-"));
  try {
    const pass = async (name: string, pick: (src: Uint8Array, i: number) => [number, number, number]) => {
      const files = { a: path.join(dir, `${name}-a.png`), b: path.join(dir, `${name}-b.png`), out: path.join(dir, `${name}-out.png`) };
      for (const [key, src] of [["a", a], ["b", b]] as const) {
        const data = new Uint8Array(width * height * 4);
        for (let i = 0; i < data.length; i += 4) data.set([...pick(src, i), 255], i);
        await writeFile(files[key], encodePngDeflate({ width, height, data }));
      }
      const args = command.slice(1).map((x) => x.replaceAll("{a}", files.a).replaceAll("{b}", files.b).replaceAll("{out}", files.out).replaceAll("{t}", String(t)));
      try {
        await run(command[0]!, args, { timeout: 120_000, windowsHide: true });
      } catch (err) {
        throw new DomainFailure("internal", tx("O comando RIFE falhou", "The RIFE command failed"), { message: (err as Error).message.slice(0, 500) });
      }
      const out = decodePng(new Uint8Array(await readFile(files.out)));
      if (out.width !== width || out.height !== height) throw new DomainFailure("internal", tx("O RIFE devolveu outro tamanho", "RIFE returned a different size"), { size: [out.width, out.height] });
      return out.data;
    };
    const colour = await pass("rgb", (s, i) => {
      const k = s[i + 3]! / 255;
      return [Math.round(s[i]! * k), Math.round(s[i + 1]! * k), Math.round(s[i + 2]! * k)];
    });
    const alpha = await pass("alpha", (s, i) => [s[i + 3]!, s[i + 3]!, s[i + 3]!]);
    const result = new Uint8Array(width * height * 4);
    for (let i = 0; i < result.length; i += 4) {
      const al = alpha[i]! < 8 ? 0 : alpha[i]!;
      if (al === 0) continue;
      const k = 255 / al;
      result[i] = Math.min(255, Math.round(colour[i]! * k));
      result[i + 1] = Math.min(255, Math.round(colour[i + 1]! * k));
      result[i + 2] = Math.min(255, Math.round(colour[i + 2]! * k));
      result[i + 3] = al;
    }
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
