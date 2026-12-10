import { z } from "zod";
import { Direction, GridPoint, gridPointInside, type Size } from "@/contracts";
import { sourceFailure } from "./repository-source";

const positive = z.number().int().positive();
const index = z.number().int().nonnegative();
const coordinate = z.number().nonnegative();
const anchor = z.tuple([coordinate, coordinate]);
const fps = z.number().min(1 / 60).max(1000);

export const ManualGrid = z.strictObject({
  frame_width: positive,
  frame_height: positive,
  columns: positive,
  frame_count: positive.max(256),
  anchor: GridPoint,
  direction: Direction,
  fps,
});

const state = z.looseObject({
  start: index.optional(),
  start_frame: index.optional(),
  frame_count: positive.max(256).optional(),
  count: positive.max(256).optional(),
  frames: positive.max(256).optional(),
  fps,
  loop: z.boolean(),
  contact: index.optional(),
  contact_frame: index.optional(),
});

const crestbound = z.looseObject({
  frame_width: positive,
  frame_height: positive,
  columns: positive,
  frame_count: positive.max(1024),
  anchor: z.union([anchor, z.object({ x: coordinate, y: coordinate }).transform(({ x, y }): [number, number] => [x, y])]),
  body_height: positive.optional(),
  native_facing: z.enum(["left", "right"]),
  states: z.record(z.string().min(1).max(100), state),
});

export interface SheetAnimation {
  name: string;
  start: number;
  count: number;
  fps: number;
  loop: boolean;
  contact?: number;
}

export function frameDuration(fps: number, index: number) {
  return Math.round((index + 1) * 1000 / fps) - Math.round(index * 1000 / fps);
}

export function parseSheet(size: Size, sidecar: Buffer | undefined, manual?: z.infer<typeof ManualGrid>) {
  let raw: unknown;
  try {
    if (sidecar) raw = JSON.parse(sidecar.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw sourceFailure("Repair the malformed JSON sidecar and preview again.", "Corrija o JSON inválido e revise a prévia novamente.");
  }
  if (!sidecar && !manual) throw sourceFailure("Configure the grid, anchor, facing and FPS for this sheet.", "Configure a grade, a âncora, a direção e o FPS desta folha.");
  const parsed = sidecar ? crestbound.safeParse(raw) : undefined;
  if (parsed && !parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    throw sourceFailure(`Invalid sprite metadata at ${field || "the root"}.`, `Metadados do sprite inválidos em ${field || "raiz"}.`);
  }
  const metadata = parsed?.data;
  const grid = metadata ?? manual!;
  const cell: Size = [grid.frame_width, grid.frame_height];
  const rows = size[1] / cell[1];
  const pixelAnchor: [number, number] = [Math.round(grid.anchor[0]), Math.round(grid.anchor[1])];
  if (grid.columns * cell[0] !== size[0] || !Number.isInteger(rows) || rows * grid.columns < grid.frame_count ||
    rows * grid.columns > 2048 || grid.anchor[0] > cell[0] || grid.anchor[1] > cell[1] || !gridPointInside(pixelAnchor, cell)) {
    throw sourceFailure("The grid or anchor does not fit the PNG dimensions.", "A grade ou âncora não cabe nas dimensões do PNG.");
  }
  const animations: SheetAnimation[] = metadata ? Object.entries(metadata.states).map(([name, value]) => ({
    name,
    start: value.start ?? value.start_frame ?? -1,
    count: value.frame_count ?? value.count ?? value.frames ?? 0,
    fps: value.fps,
    loop: value.loop,
    contact: value.contact ?? value.contact_frame,
  })) : [{ name: "default", start: 0, count: grid.frame_count, fps: manual!.fps, loop: true }];
  if (!animations.length || animations.length > 64 || animations.some((a) => a.start < 0 || a.count < 1 || a.start + a.count > grid.frame_count)) {
    throw sourceFailure("Declare between 1 and 64 animations with valid frame ranges.", "Declare entre 1 e 64 animações com intervalos de quadros válidos.");
  }
  const direction: Direction = metadata ? metadata.native_facing === "left" ? "W" : "E" : manual!.direction;
  return { cell, rows, columns: grid.columns, count: grid.frame_count, anchor: pixelAnchor, nativeAnchor: grid.anchor, direction, animations, metadata: raw };
}
