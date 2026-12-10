// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { I18nProvider } from "@/i18n/client";
import { RepositoryImportPanel } from "./repository-import-panel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const enter = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name, { exact: true }), { target: { value } });

test("previews a public branch, imports the selected sheets and reports partial failures", async () => {
  const sheets = ["kai.png", "almyra.png", "gell.png"].map((path) => ({
    path, status: "new", digest: path, metadata: true, grid: [32, 48], animations: [{ name: "idle" }],
  }));
  const requests: { action: string; sheet?: { path: string }; source: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(request);
    if (request.action === "preview") return Response.json({ sheets, removed: ["silas.png"], branch: "main", commit: "a".repeat(40) });
    return request.sheet.path === "almyra.png"
      ? Response.json({ message: "Sheet changed", code: "validation_failed" }, { status: 422 })
      : Response.json({ status: "imported" });
  }));
  const refresh = vi.fn();
  render(<I18nProvider locale="en"><RepositoryImportPanel projectId="test" onChanged={refresh} /></I18nProvider>);
  enter("Source", "github");
  enter("GitHub URL", "https://github.com/example/cast");
  enter("Asset directory", "assets/cast");
  enter("Branch", "main");
  press("Preview");
  expect(await screen.findByText("Missing upstream · silas.png")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "gell.png" }));
  press("Import selected (2)");
  expect(await screen.findByText(/almyra\.png · Sheet changed/)).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("1 of 2 sheets processed");
  expect(requests.map((request) => request.sheet?.path ?? request.action)).toEqual(["preview", "kai.png", "almyra.png", "preview"]);
  expect(requests[0]?.source).toEqual({ kind: "github", location: "https://github.com/example/cast", directory: "assets/cast", branch: "main" });
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("previews an unmatched PNG and sends an explicit grid for validation", async () => {
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:sheet", revokeObjectURL: revoke }));
  const requests: { action: string; sheets?: { path: string; manual: unknown }[] }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(request);
    if (request.action === "image") return new Response("PNG bytes");
    return Response.json({ removed: [], sheets: [{ path: "sprite.png", metadata: false, status: "invalid", message: { en: "Configure the grid", "pt-BR": "Configure a grade" } }] });
  }));
  render(<I18nProvider locale="en"><RepositoryImportPanel projectId="test" onChanged={() => undefined} /></I18nProvider>);
  enter("Absolute path", "/fixtures");
  press("Preview");
  await screen.findByText(/Configure the grid/);
  press("View sheet");
  const image = await screen.findByRole("img", { name: "sprite.png" });
  fireEvent.load(image);
  enter("Frame width", "18");
  enter("Frame height", "24");
  enter("Columns", "2");
  enter("Frames", "2");
  enter("Anchor X", "9");
  enter("Anchor Y", "22");
  enter("Facing", "W");
  press("Validate grid");
  await waitFor(() => expect(requests.at(-1)?.sheets?.[0]).toEqual({ path: "sprite.png", manual: {
    frame_width: 18, frame_height: 24, columns: 2, frame_count: 2, anchor: [9, 22], direction: "W", fps: 12,
  } }));
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh preview" }) as HTMLButtonElement).disabled).toBe(false));
  enter("Absolute path", "/other");
  expect(screen.queryByRole("img", { name: "sprite.png" })).toBeNull();
  expect(revoke).toHaveBeenCalledWith("blob:sheet");
});
