import { api, json, readJson } from "@/server/http";
import { repositoryImport, RepositoryImportInput } from "@/server/library/repository-import";

export const POST = api<{ projectId: string }>(async (request, { studio, params }) => {
  const result = await repositoryImport(studio, params.projectId, await readJson(request, RepositoryImportInput));
  if ("png" in result && result.png) {
    return new Response(new Uint8Array(result.png), {
      headers: { "content-type": "image/png", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  }
  return json(result);
});
