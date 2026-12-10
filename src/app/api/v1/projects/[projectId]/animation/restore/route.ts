import { api, json, readJson } from "@/server/http";
import { RestoreInput, restoreClipRevision } from "@/server/animation/reprocess";

/** Publishes an earlier clip revision again as the newest candidate (same files); approved revisions stay as they are. */
export const POST = api<{ projectId: string }>(async (req, { params, studio }) => {
  const body = await readJson(req, RestoreInput);
  const result = restoreClipRevision(studio, params.projectId, body);
  return json(result, result.unchanged ? 200 : 201);
});
