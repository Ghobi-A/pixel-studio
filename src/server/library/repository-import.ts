import { createHash } from "node:crypto";
import { z } from "zod";
import { Id, Sha256Hex, type BasePayload, type ClipPayload } from "@/contracts";
import { canonicalDigest } from "@/domain/canonical-json";
import { createAsset, getAsset, getProject, getRevision, publishRevision, reviewRevision, type BlobRecord, type PublishFile } from "../catalog/catalog";
import { DomainFailure } from "../errors";
import type { Studio } from "../studio";
import { slugify } from "../util";
import { githubRepository } from "./github-source";
import { runLocal } from "./local";
import { MAX_SOURCE_JSON, MAX_SOURCE_PNG, pngSize, SOURCE_METADATA, SOURCE_SHEET } from "./repository-attachments";
import { localDirectory, localRepository, sourceFailure, type RepositorySource } from "./repository-source";
import { frameDuration, ManualGrid, parseSheet } from "./sprite-sheet-adapter";

const source = z.strictObject({
  kind: z.enum(["directory", "git", "github"]),
  location: z.string().min(1).max(2048),
  directory: z.string().max(1024),
  branch: z.string().max(255),
});
const sheet = z.strictObject({ path: z.string().min(1).max(2048), manual: ManualGrid.optional() });
export const RepositoryImportInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), source, sheets: z.array(sheet).max(100).optional() }),
  z.strictObject({ action: z.literal("import"), source, sheet: sheet.extend({ digest: Sha256Hex }) }),
  z.strictObject({ action: z.literal("image"), source, path: sheet.shape.path }),
  z.strictObject({ action: z.literal("reference"), clipRevisionId: Id, frameId: Id }),
]);

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

async function readSheet(repository: RepositorySource, path: string, manual?: z.infer<typeof ManualGrid>) {
  const png = await repository.read(path, MAX_SOURCE_PNG);
  const size = pngSize(png);
  const jsonPath = path.replace(/\.png$/i, ".json");
  const candidates = repository.files.filter((file) => file.toLowerCase() === jsonPath.toLowerCase());
  if (candidates.length > 1) throw sourceFailure("Multiple JSON sidecars match this PNG.", "Vários arquivos JSON correspondem a este PNG.");
  const sidecar = candidates[0] ? await repository.read(candidates[0], MAX_SOURCE_JSON) : undefined;
  const layout = parseSheet(size, sidecar, manual);
  const pngHash = hash(png);
  const metadataHash = sidecar ? hash(sidecar) : canonicalDigest(manual ?? null);
  const contentHash = hash(`${pngHash}:${metadataHash}`);
  const digest = hash(JSON.stringify([repository.identity, repository.branch, repository.commit, path, contentHash]));
  return { png, sidecar, size, layout, pngHash, metadataHash, contentHash, digest };
}

type Imported = { source_path: string; content_hash: string; assets_json: string; manual_json: string | null };
type ImportedAsset = { key: string; assetId: string };

function frameReference(studio: Studio, projectId: string, clipRevisionId: string, frameId: string) {
  return studio.db.transaction(() => {
    const revision = getRevision(studio.db, projectId, clipRevisionId);
    const original = getAsset(studio.db, projectId, revision.assetId);
    if (original.kind !== "clip" || original.family !== "character" || revision.status !== "approved" ||
      !revision.files.some((file) => file.role === "source_sheet")) {
      throw sourceFailure("Select a frame from an approved repository clip.", "Selecione um quadro de um clipe aprovado do repositório.");
    }
    const clip = revision.payload as ClipPayload;
    const frame = clip.frames.find((frame) => frame.frameId === frameId);
    const layer = frame?.layers[0];
    const file = revision.files.find((file) => file.fileKey === layer?.fileId);
    if (!frame || !layer || frame.layers.length !== 1 || !file || file.metadata.width !== clip.logicalSize[0] || file.metadata.height !== clip.logicalSize[1] ||
      layer.offset.some(Boolean) || layer.rect[0] || layer.rect[1] || layer.rect[2] !== clip.logicalSize[0] || layer.rect[3] !== clip.logicalSize[1]) {
      throw sourceFailure("Select a frame stored as its own full-size image.", "Selecione um quadro armazenado como imagem inteira.");
    }
    const asset = createAsset(studio.db, studio.clock, { projectId, family: "character", kind: "base", name: `${original.name.slice(0, 90)} · ${frameId}` });
    const base = publishRevision(studio.db, studio.clock, {
      projectId, assetId: asset.id, origin: "composition", styleRevisionId: null,
      payload: {
        logicalSize: clip.logicalSize, groundOrigin: clip.pivot, state: "default", predecessorRevisionId: null,
        views: [{ direction: clip.direction, rect: layer.rect, sourceOffset: layer.offset, fileId: "view" }],
      } satisfies BasePayload,
      files: [{ fileKey: "view", role: "view", idx: 0, blob: { ...file, modality: "raster" } }],
      edges: [{ toRevisionId: revision.id, role: "source", ordinal: 0, runtime: false }],
    });
    reviewRevision(studio.db, studio.clock, { projectId, assetId: asset.id, revisionId: base.id, decision: "approve", expectedActiveRevisionId: null, reason: null });
    return { assetId: asset.id, revisionId: base.id };
  });
}

export async function repositoryImport(studio: Studio, projectId: string, input: z.infer<typeof RepositoryImportInput>) {
  getProject(studio.db, projectId);
  if (input.action === "reference") return frameReference(studio, projectId, input.clipRevisionId, input.frameId);
  const { kind, location, directory, branch } = input.source;
  const selected = kind === "github" ? githubRepository(location, directory, branch, input.action === "preview")
    : kind === "git" ? localRepository(location, directory, branch) : localDirectory(location, directory);
  const repository = await selected.catch((error: unknown) => {
    if (error instanceof Error && "code" in error && ["ENOENT", "EACCES", "ENOTDIR", "EPERM"].includes(String(error.code))) {
      throw sourceFailure("Check that the source directory exists and can be read.", "Verifique se o diretório de origem existe e pode ser lido.");
    }
    throw error;
  });
  const sourceKey = hash(JSON.stringify([kind, repository.identity, repository.branch]));
  const paths = repository.files.filter((file) => /\.png$/i.test(file));
  if (paths.length > 100) throw sourceFailure("Select an asset directory containing at most 100 PNGs.", "Selecione um diretório com até 100 PNGs.");
  const known = new Map(studio.db.all<Imported>(
    "SELECT source_path, content_hash, assets_json, manual_json FROM repository_imports WHERE project_id = :projectId AND source_key = :sourceKey",
    { projectId, sourceKey },
  ).map((row) => [row.source_path, row]));
  if (input.action === "image") {
    if (!paths.includes(input.path)) throw sourceFailure("Select a discovered PNG.", "Selecione um PNG encontrado na prévia.");
    const png = await repository.read(input.path, MAX_SOURCE_PNG);
    pngSize(png);
    return { png };
  }
  if (input.action === "preview") {
    const sheets = [];
    for (const path of paths) {
      const metadata = repository.files.some((file) => file.toLowerCase() === path.replace(/\.png$/i, ".json").toLowerCase());
      try {
        const previous = known.get(path);
        const manual = input.sheets?.find((item) => item.path === path)?.manual ??
          (previous?.manual_json ? ManualGrid.parse(JSON.parse(previous.manual_json)) : undefined);
        const entry = await readSheet(repository, path, manual);
        sheets.push({ path, metadata, digest: entry.digest, size: entry.size, grid: entry.layout.cell,
          columns: entry.layout.columns, count: entry.layout.count, animations: entry.layout.animations, manual,
          status: previous ? previous.content_hash === entry.contentHash ? "unchanged" : "modified" : "new" });
      } catch (error) {
        const failure = error instanceof DomainFailure ? error : sourceFailure("Cannot read the sheet or its sidecar.", "Não foi possível ler a folha ou seus metadados.");
        sheets.push({ path, metadata, status: "invalid", message: failure.messages });
      }
    }
    const prefix = directory ? `${directory}/` : "";
    return { sheets, branch: repository.branch, commit: repository.commit, removed: [...known.keys()].filter((file) => file.startsWith(prefix) && !paths.includes(file)) };
  }

  const { path, digest } = input.sheet;
  const storedManual = known.get(path)?.manual_json;
  const manual = input.sheet.manual ?? (storedManual ? ManualGrid.parse(JSON.parse(storedManual)) : undefined);
  if (!paths.includes(path)) throw sourceFailure("The selected PNG is missing. Preview the source again.", "O PNG selecionado está ausente. Revise a prévia novamente.");
  const entry = await readSheet(repository, path, manual);
  if (digest !== entry.digest) throw sourceFailure("The source changed. Preview it before importing.", "A origem mudou. Revise a prévia antes de importar.");
  if (known.get(path)?.content_hash === entry.contentHash) return { status: "unchanged" };
  const stored = await studio.blobs.putBytes(entry.png);
  const sheetBlob: BlobRecord = { ...stored, mime: "image/png", modality: "raster", metadata: { width: entry.size[0], height: entry.size[1] } };
  const originals: PublishFile[] = [{ fileKey: SOURCE_SHEET, role: "source_sheet", idx: 0, blob: sheetBlob }];
  if (entry.sidecar) originals.push({
    fileKey: SOURCE_METADATA, role: "source_metadata", idx: 0,
    blob: { ...await studio.blobs.putBytes(entry.sidecar), mime: "application/json", modality: "data", metadata: {} },
  });
  const { layout } = entry;
  const ids = Array.from({ length: layout.count }, (_, index) => `frame-${index}`);
  const frames = await runLocal(studio, "slice_grid", [{ role: "source", sha256: sheetBlob.sha256 }], {
    version: 1,
    grid: { rows: layout.rows, columns: layout.columns, cell: layout.cell, traversal: "row_major", margin: [0, 0], spacing: [0, 0] },
    frameIds: ids, durationMs: ids.map(() => 100), pivot: layout.anchor, emptyCells: [],
  });
  const byKey = new Map(frames.outputs.map((output) => [output.key, output.blob]));
  const rect: [number, number, number, number] = [0, 0, ...layout.cell];
  const name = path.split("/").at(-1)!.replace(/\.png$/i, "").replace(/[_-]+/g, " ").trim().slice(0, 120) || "Sprite";

  return studio.db.transaction(() => {
    const current = studio.db.get<Pick<Imported, "content_hash" | "assets_json">>(
      "SELECT content_hash, assets_json FROM repository_imports WHERE project_id = :projectId AND source_key = :sourceKey AND source_path = :path",
      { projectId, sourceKey, path },
    );
    if (current?.content_hash === entry.contentHash) return { status: "unchanged" };
    if (current?.content_hash !== known.get(path)?.content_hash) {
      throw sourceFailure("Another import updated this sheet. Preview it again.", "Outra importação atualizou esta folha. Revise a prévia novamente.");
    }
    const assets = new Map<string, string>((current ? JSON.parse(current.assets_json) as ImportedAsset[] : []).map(({ key, assetId }) => [key, assetId]));
    const technicalReport = { repositoryImport: {
      repository: repository.identity, branch: repository.branch, commit: repository.commit, path,
      contentHash: entry.contentHash, pngHash: entry.pngHash, metadataHash: entry.metadataHash,
      importedAt: studio.clock.now().toISOString(), metadata: layout.metadata, manual,
    } };
    function publish(key: string, kind: "base" | "clip", name: string, payload: BasePayload | ClipPayload, files: PublishFile[], baseAssetId?: string) {
      const id = assets.get(key);
      const previous = id ? getAsset(studio.db, projectId, id) : undefined;
      const asset = previous && !previous.archivedAt ? previous : createAsset(studio.db, studio.clock, { projectId, family: "character", kind, name: name.slice(0, 120) });
      assets.set(key, asset.id);
      const revision = publishRevision(studio.db, studio.clock, { projectId, assetId: asset.id, styleRevisionId: null, origin: "import", payload,
        files: [...files, ...originals], technicalReport: { ...technicalReport, baseAssetId } });
      if (!asset.approvedRevisionId) reviewRevision(studio.db, studio.clock, {
        projectId, assetId: asset.id, revisionId: revision.id, decision: "approve", reason: null, expectedActiveRevisionId: null,
      });
      return revision;
    }
    const first = layout.animations.find((animation) => animation.name === "idle")?.start ?? 0;
    const base = publish("base", "base", name, {
      logicalSize: layout.cell, groundOrigin: layout.anchor, state: "default", predecessorRevisionId: null,
      views: [{ fileId: "view", rect, sourceOffset: [0, 0], direction: layout.direction }],
    }, [
      { fileKey: "view", role: "view", idx: 0, blob: byKey.get(ids[first]!)! },
    ]);
    for (const animation of layout.animations) {
      const keys = ids.slice(animation.start, animation.start + animation.count);
      publish(`clip:${animation.name}`, "clip", `${name} · ${animation.name}`, {
        action: slugify(animation.name), state: null, stance: null, direction: layout.direction, logicalSize: layout.cell,
        pivot: layout.anchor, margins: { left: 0, right: 0, top: 0, bottom: 0 }, playback: animation.loop ? "loop" : "once",
        rigRevisionId: null, motionRevisionId: null, events: [],
        frames: keys.map((key, index) => ({
          frameId: key, sockets: [], rootOffset: [0, 0],
          durationMs: frameDuration(animation.fps, index),
          layers: [{ partId: "body", fileId: key, rect, offset: [0, 0] }],
        })),
      }, keys.map((key, idx) => ({ fileKey: key, role: "frame", idx, blob: byKey.get(key)! })), base.assetId);
    }
    studio.db.run(
      `INSERT INTO repository_imports (project_id, source_key, source_path, content_hash, assets_json, manual_json)
       VALUES (:projectId, :sourceKey, :path, :contentHash, :assets, :manual)
       ON CONFLICT (project_id, source_key, source_path) DO UPDATE SET content_hash = excluded.content_hash,
         assets_json = excluded.assets_json, manual_json = excluded.manual_json`,
      { projectId, sourceKey, path, contentHash: entry.contentHash, manual: !entry.sidecar && manual ? JSON.stringify(manual) : null,
        assets: JSON.stringify([...assets].map(([key, assetId]) => ({ key, assetId }))) },
    );
    return { status: current ? "updated" : "imported", assetId: base.assetId };
  });
}
