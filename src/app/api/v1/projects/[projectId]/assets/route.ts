import { AssetFamily } from "@/contracts";
import { assetLineage, createAsset, listAssets, listRevisions } from "@/server/catalog/catalog";
import { api, json, readJson } from "@/server/http";
import { tagsByAsset } from "@/server/library/library";
import { CreateAssetInput } from "@/server/services";

export const GET = api<{ projectId: string }>(async (req, { params, studio }) => {
  const query = new URL(req.url).searchParams;
  const family = query.get("family");
  const parsed = family ? AssetFamily.safeParse(family) : null;
  const { projectId } = params;
  const assets = listAssets(studio.db, projectId, parsed?.success ? { family: parsed.data } : {});
  if (query.get("view") === "workspace") {
    return json({
      assets: assets.map((asset) => ({ asset, revisions: listRevisions(studio.db, projectId, asset.id), lineage: assetLineage(studio.db, projectId, asset.id) })),
      tags: tagsByAsset(studio, projectId),
    });
  }
  return json({ assets });
});

export const POST = api<{ projectId: string }>(async (req, { params, studio }) => {
  const body = await readJson(req, CreateAssetInput);
  return json({ asset: createAsset(studio.db, studio.clock, { projectId: params.projectId, ...body }) }, 201);
});
