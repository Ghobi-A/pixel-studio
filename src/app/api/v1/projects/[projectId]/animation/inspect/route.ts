import { Id } from "@/contracts";
import { tx } from "@/i18n/locales";
import { DomainFailure } from "@/server/errors";
import { api, json } from "@/server/http";
import { inspectClip } from "@/server/animation/reprocess";

/** Comparison data for one clip revision: reference, raw sheet, grid, scale, alpha, warnings and history. */
export const GET = api<{ projectId: string }>(async (req, { params, studio }) => {
  const revisionId = Id.safeParse(new URL(req.url).searchParams.get("revisionId"));
  if (!revisionId.success) throw new DomainFailure("validation_failed", tx("Informe revisionId", "Provide revisionId"));
  return json(inspectClip(studio, params.projectId, revisionId.data));
});
