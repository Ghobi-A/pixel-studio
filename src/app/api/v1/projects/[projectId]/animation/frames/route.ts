import { z } from "zod";
import { AlignInput, alignClip, AnalyzeInput, analyzeClip, EditFramesInput, editClipFrames, InbetweenInput, inbetweenClip } from "@/server/animation/frame-tools";
import { api, json, readJson } from "@/server/http";

const FramesRequest = z.discriminatedUnion("action", [
  AnalyzeInput.extend({ action: z.literal("analyze") }),
  EditFramesInput.extend({ action: z.literal("edit") }),
  AlignInput.extend({ action: z.literal("align") }),
  InbetweenInput.extend({ action: z.literal("inbetween") }),
]);

/** Local frame tools: analysis, edits, alignment and in-betweens. Edits publish candidates; nothing calls a provider. */
export const POST = api<{ projectId: string }>(async (req, { params, studio }) => {
  const { action, ...body } = await readJson(req, FramesRequest);
  const p = params.projectId;
  if (action === "analyze") return json(await analyzeClip(studio, p, body as z.input<typeof AnalyzeInput>));
  const result =
    action === "edit" ? await editClipFrames(studio, p, body as z.input<typeof EditFramesInput>)
    : action === "align" ? await alignClip(studio, p, body as z.input<typeof AlignInput>)
    : await inbetweenClip(studio, p, body as z.input<typeof InbetweenInput>);
  return json(result, "unchanged" in result && result.unchanged ? 200 : result.reused ? 200 : 201);
});
