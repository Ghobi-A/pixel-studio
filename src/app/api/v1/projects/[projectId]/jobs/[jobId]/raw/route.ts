import { api, json } from "@/server/http";
import { jobRawOutputs } from "@/server/services";

/** Raw provider outputs of a generation job, kept even when publishing failed. */
export const GET = api<{ projectId: string; jobId: string }>(async (_req, { params, studio }) => json(jobRawOutputs(studio, params.projectId, params.jobId)));
