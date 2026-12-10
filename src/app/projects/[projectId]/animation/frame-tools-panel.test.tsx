// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { RevisionView } from "@/server/catalog/catalog";
import { I18nProvider } from "@/i18n/client";
import { FrameToolsPanel } from "./frame-tools-panel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const frame = (frameId: string) => ({ frameId, durationMs: 80, layers: [], sockets: [], rootOffset: [0, 0] });
const revision = {
  id: "rev_1",
  number: 2,
  payload: { frames: [frame("f01"), frame("f02"), frame("f03")], events: [{ eventId: "hit", frameId: "f02", kind: "hit" }], playback: "loop" },
} as unknown as RevisionView;

test("analyses, edits and aligns through the frames route, selecting the new candidate", async () => {
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push(body);
    if (body.action === "analyze") {
      return Response.json({
        analysis: { loop: { checked: true, ok: false, warnings: [{ "pt-BR": "emenda", en: "The loop will pop" }] }, alignment: { groundSpreadYPx: 3, footSpreadXPx: 12, warnings: [] } },
        plan: { suggestions: [{ afterFrameId: "f01", localInbetweens: 1 }] },
      });
    }
    if (body.action === "align") return Response.json({ revision: { id: "rev_1", number: 2 }, unchanged: true });
    if (body.action === "inbetween") return Response.json({ message: "No transition moves far enough", code: "validation_failed" }, { status: 422 });
    return Response.json({ revision: { id: "rev_new", number: 3 } }, { status: 201 });
  }));
  const onSaved = vi.fn();
  render(<I18nProvider locale="en"><FrameToolsPanel projectId="p" revision={revision} onSaved={onSaved} /></I18nProvider>);
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  press("Analyse");
  expect(await screen.findByText("Loop seam")).toBeTruthy();
  expect(screen.getByText("The loop will pop")).toBeTruthy();
  expect(screen.getByText("Ground spread 3px · foot spread 12px")).toBeTruthy();
  expect(screen.getByText("1 transition needs in-betweens or a new pose")).toBeTruthy();

  fireEvent.change(screen.getByLabelText("Frame"), { target: { value: "f02" } });
  fireEvent.change(screen.getByLabelText("Duration (ms)"), { target: { value: "120" } });
  press("Apply duration");
  expect(await screen.findByText("Candidate revision r3 created")).toBeTruthy();
  expect(onSaved).toHaveBeenCalledWith("rev_new");
  press("Delete");
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  await vi.waitFor(() => expect((screen.getByRole("button", { name: "Move later" }) as HTMLButtonElement).disabled).toBe(false));
  press("Move later");
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  await vi.waitFor(() => expect((screen.getByRole("button", { name: "Align to pivot" }) as HTMLButtonElement).disabled).toBe(false));
  press("Align to pivot");
  expect(await screen.findByText("Nothing changed")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Engine"), { target: { value: "blend" } });
  press("Add suggested in-betweens");
  expect(await screen.findByText(/No transition moves far enough/)).toBeTruthy();

  expect(requests.map((r) => r.action)).toEqual(["analyze", "edit", "edit", "edit", "align", "inbetween"]);
  expect(requests[1]).toMatchObject({ clipRevisionId: "rev_1", edits: [{ op: "set_duration", frameId: "f02", durationMs: 120 }] });
  // f02 carries the hit event: deleting it moves the marker instead of dropping it.
  expect(requests[2]).toMatchObject({ edits: [{ op: "delete", frameId: "f02", moveEventsTo: "f01" }] });
  expect(requests[3]).toMatchObject({ edits: [{ op: "move", frameId: "f02", toIndex: 2 }] });
  expect(requests[5]).toMatchObject({ engine: "blend" });
  expect((screen.getByRole("button", { name: "Move earlier" }) as HTMLButtonElement).disabled).toBe(false);
});
