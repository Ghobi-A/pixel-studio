import { api, json, readJson } from "@/server/http";
import { ReprocessInput, reprocessClip } from "@/server/animation/reprocess";

/** Runs the local sheet pipeline again on the kept raw provider image: preview, or a new candidate revision. No provider call. */
export const POST = api<{ projectId: string }>(async (req, { params, studio }) => {
  const body = await readJson(req, ReprocessInput);
  const result = await reprocessClip(studio, params.projectId, body);
  return json(result, result.preview ? 200 : 201);
});
