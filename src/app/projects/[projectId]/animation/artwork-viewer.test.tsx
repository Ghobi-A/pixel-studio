// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AssetView, RevisionView } from "@/server/catalog/catalog";
import { I18nProvider } from "@/i18n/client";
import { ArtworkViewer } from "./artwork-viewer";
import { GenerationGallery } from "./generation-gallery";

/** jsdom has no 2D canvas: a recording stub with one opaque pixel at (1, 1) is enough to drive the viewer. */
function stubCanvas() {
  const draws: unknown[][] = [];
  const ctx = {
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    clearRect: vi.fn(),
    drawImage: vi.fn((...args: unknown[]) => draws.push(args)),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      if (w > 1 && h > 1) data[(1 * w + 1) * 4 + 3] = 255;
      return { data, width: w, height: h };
    }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ctx) as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (cb: BlobCallback) {
    cb(new Blob(["png"], { type: "image/png" }));
  });
  return { ctx, draws };
}

/** Images "load" on the next tick with a size encoded in the URL (`…/media/raw` is 12×8). */
class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 0;
  naturalHeight = 0;
  complete = false;
  set src(value: string) {
    const [w, h] = value.endsWith("/raw") ? [12, 8] : value.endsWith("/ref") ? [6, 6] : [4, 4];
    setTimeout(() => {
      Object.assign(this, { naturalWidth: w, naturalHeight: h, complete: true });
      this.onload?.();
    }, 0);
  }
}

const clipPayload = {
  logicalSize: [4, 4],
  pivot: [2, 4],
  direction: "E",
  playback: "loop",
  frames: [1, 2, 3].map((i) => ({ frameId: `f0${i}`, durationMs: 100 * i, layers: [{ fileId: `k${i}`, rect: [0, 0, 4, 4], offset: [0, 0] }] })),
};
const files = [1, 2, 3].map((i) => ({ id: `frame${i}`, fileKey: `k${i}`, role: "frame" }));
const asset = { id: "a1", name: "Kai Warrior · flaming sword · E", approvedRevisionId: "r2" } as AssetView;
const r1 = { id: "r1", assetId: "a1", number: 1, status: "rejected", origin: "generation", createdAt: "2026-12-10T19:42:42Z", predecessorId: null, payload: clipPayload, files, technicalReport: { operation: "animate_text", warnings: [{ "pt-BR": "Aviso", en: "Cell clipped" }] } } as unknown as RevisionView;
const r2 = { ...r1, id: "r2", number: 2, status: "approved", origin: "local_process", createdAt: "2026-12-10T20:18:15Z", predecessorId: "r1", technicalReport: { operation: "reprocess_animation", processing: { mode: "native_detail" } } } as unknown as RevisionView;
const inspection = (revisionId: string) => ({
  revisionId,
  frames: [],
  raw: { fileId: "raw", size: [12, 8] },
  strip: { fileId: revisionId === "r2" ? "strip" : null },
  reference: { fileId: "ref", assetName: "Kai Warrior", size: [6, 6], groundOrigin: [3, 6] },
  sheet: { sheetSize: [12, 8], frames: [0, 1, 2].map((i) => ({ regionRect: [i * 4, 0, 4, 4] })) },
  processing: { mode: "native_detail" },
  warnings: [],
});

let created: Blob[];
beforeEach(() => {
  created = [];
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: (b: Blob) => (created.push(b), "blob:x"), revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(inspection(new URL(url, "http://x").searchParams.get("revisionId")!))));
  // Give the stage a real size so fitting is measurable.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(150);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderViewer(onClose = vi.fn()) {
  stubCanvas();
  const prompt = { jobId: "job1", brief: "Flaming sword attack", compiled: "Folha de animação…" };
  render(
    <I18nProvider locale="en">
      <ArtworkViewer projectId="p" asset={asset} revisions={[r1, r2]} revisionId="r2" promptFor={(r) => (r.id === "r1" || r.id === "r2" ? prompt : null)} onClose={onClose} />
    </I18nProvider>,
  );
  return { dialog: screen.getByRole("dialog", { name: "Kai Warrior · flaming sword · E · r2" }), onClose };
}

const art = (name: RegExp) => screen.getByRole("img", { name });
const zoomOf = (name: RegExp) => Number(art(name).getAttribute("data-zoom"));

test("fits the artwork to the stage, switches modes at native sizes and zooms on request", async () => {
  const { dialog } = renderViewer();
  // 4×4 frame on a 200×150 stage (24 px padding): fits at 25×, not 1×.
  await waitFor(() => expect(zoomOf(/Processed animation · r2/)).toBe(25));
  expect((art(/Processed animation/) as HTMLCanvasElement).width).toBe(4);
  expect(within(dialog).getByText("Flaming sword attack")).toBeTruthy();
  expect(within(dialog).getByText("Preserve native detail")).toBeTruthy();

  const mode = within(dialog).getByRole("combobox", { name: /^View/ });
  await waitFor(() => expect((within(mode).getByRole("option", { name: "Raw generated image" }) as HTMLOptionElement).disabled).toBe(false));
  fireEvent.change(mode, { target: { value: "raw" } });
  expect((art(/Raw generated image/) as HTMLCanvasElement).width).toBe(12);
  fireEvent.change(mode, { target: { value: "sheet" } });
  expect((art(/Processed sprite sheet/) as HTMLCanvasElement).width).toBe(12);
  fireEvent.change(mode, { target: { value: "reference" } });
  expect((art(/Character reference/) as HTMLCanvasElement).width).toBe(6);
  fireEvent.change(mode, { target: { value: "rawFrame" } });
  expect((art(/Raw frame/) as HTMLCanvasElement).width).toBe(4);
  fireEvent.change(mode, { target: { value: "frame" } });

  fireEvent.click(within(dialog).getByRole("button", { name: "Actual size (1:1)" }));
  expect(zoomOf(/Processed animation/)).toBe(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
  expect(zoomOf(/Processed animation/)).toBe(1.5);
  fireEvent.click(within(dialog).getByRole("button", { name: "Zoom out" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Zoom out" }));
  expect(zoomOf(/Processed animation/)).toBe(0.75);
  fireEvent.change(within(dialog).getByRole("slider", { name: "Zoom" }), { target: { value: "2" } });
  expect(zoomOf(/Processed animation/)).toBe(4);
  fireEvent.keyDown(dialog, { key: "0" });
  expect(zoomOf(/Processed animation/)).toBe(25);
  fireEvent.keyDown(dialog, { key: "1" });
  expect(zoomOf(/Processed animation/)).toBe(1);
  fireEvent.keyDown(dialog, { key: "+" });
  expect(zoomOf(/Processed animation/)).toBe(1.5);
  fireEvent.keyDown(dialog, { key: "-" });
  expect(zoomOf(/Processed animation/)).toBe(1);

  // Drag to pan; the wheel zooms around the cursor.
  const pane = dialog.querySelector(".viewer-pane") as HTMLElement;
  pane.setPointerCapture = vi.fn();
  fireEvent.pointerDown(pane, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerMove(pane, { clientX: 40, clientY: 30, pointerId: 1 });
  fireEvent.pointerUp(pane, { pointerId: 1 });
  expect((dialog.querySelector(".viewer-art") as HTMLElement).style.transform).toContain("translate(30px, 20px)");
  fireEvent.wheel(pane, { deltaY: -100, clientX: 0, clientY: 0 });
  expect(zoomOf(/Processed animation/)).toBeCloseTo(1.15);
  fireEvent.click(within(dialog).getByRole("button", { name: "Fit" }));
  expect(zoomOf(/Processed animation/)).toBe(25);

  // Display-only settings.
  fireEvent.change(within(dialog).getByRole("combobox", { name: /^Background/ }), { target: { value: "custom" } });
  fireEvent.change(within(dialog).getByLabelText("Custom background colour"), { target: { value: "#ff0000" } });
  expect(pane.style.background).toContain("rgb(255, 0, 0)");
  fireEvent.change(within(dialog).getByRole("combobox", { name: /^Preview filtering/ }), { target: { value: "smooth" } });
  expect(art(/Processed animation/).className).toBe("viewer-smooth");
});

test("steps the timeline, draws overlays, compares revisions in sync and downloads", async () => {
  const { dialog, onClose } = renderViewer();
  await waitFor(() => expect(within(dialog).getByRole("link", { name: "Original image (raw)" })).toBeTruthy());
  expect(within(dialog).getByRole("link", { name: "Processed sheet (PNG)" }).getAttribute("download")).toBe("kai-warrior-flaming-sword-e-r2-sheet.png");

  fireEvent.click(within(dialog).getByRole("button", { name: "Frame f02, 200 ms" }));
  expect(within(dialog).getByText("Frame 2/3 · f02 · 200 ms")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Next frame" }));
  expect(within(dialog).getByText(/^Frame 3\/3/)).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  expect(within(dialog).getByText(/^Frame 1\/3/)).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  fireEvent.click(within(dialog).getByRole("button", { name: "First frame" }));
  expect(within(dialog).getByText(/^Frame 1\/3/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Last frame" }));
  expect(within(dialog).getByText(/^Frame 3\/3/)).toBeTruthy();

  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Bounding box" }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Pivot" }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Onion skin" }));
  const box = await screen.findByTestId("viewer-bbox");
  expect([box.getAttribute("x"), box.getAttribute("y"), box.getAttribute("width")]).toEqual(["1", "1", "1"]);

  // Compare with r1's raw cell: both panes share the zoom.
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Compare side by side" }));
  fireEvent.change(within(dialog).getByRole("combobox", { name: /^Revision/ }), { target: { value: "r1" } });
  await waitFor(() => expect(art(/Raw frame · r1/)).toBeTruthy());
  expect(zoomOf(/Raw frame · r1/)).toBe(zoomOf(/Processed animation · r2/));
  fireEvent.change(within(dialog).getByRole("combobox", { name: /^Compare with/ }), { target: { value: "frame" } });
  expect(art(/Processed animation · r1/)).toBeTruthy();

  // Playback controls.
  fireEvent.change(within(dialog).getByRole("combobox", { name: /^Speed/ }), { target: { value: "2" } });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Loop" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Play" }));
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Play" })).toBeTruthy(), { timeout: 3000 });
  fireEvent.keyDown(dialog, { key: " " });
  expect(within(dialog).getByRole("button", { name: "Pause" })).toBeTruthy();

  // Downloads: GIF preview, the current frame and one listed frame.
  fireEvent.click(within(dialog).getByRole("button", { name: "Animated preview (GIF)" }));
  await waitFor(() => expect(created.map((b) => b.type)).toEqual(["image/gif"]));
  expect(new TextDecoder().decode((await created[0]!.arrayBuffer()).slice(0, 6))).toBe("GIF89a");
  fireEvent.click(within(dialog).getByRole("button", { name: "Current frame (PNG)" }));
  await waitFor(() => expect(created).toHaveLength(2));
  await waitFor(() => expect((within(dialog).getByRole("button", { name: "f02.png" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(dialog).getByRole("button", { name: "f02.png" }));
  await waitFor(() => expect(created.map((b) => b.type)).toEqual(["image/gif", "image/png", "image/png"]));

  // Revision history switches the shown revision; r1 has no strip file, so its sheet is composed.
  fireEvent.click(within(dialog).getByRole("button", { name: "Show r1" }));
  expect(screen.getByRole("dialog", { name: /· r1$/ })).toBeTruthy();
  expect(within(dialog).getByText("Cell clipped")).toBeTruthy();
  fireEvent.click(await within(dialog).findByRole("button", { name: "Processed sheet (PNG)" }));
  await waitFor(() => expect(created).toHaveLength(4));

  fireEvent.keyDown(within(dialog).getByRole("combobox", { name: /^Speed/ }), { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(2);
});

test("shows a message when an image source is missing and toggles fullscreen", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "gone", code: "not_found" }, { status: 404 })));
  const requestFullscreen = vi.fn(async () => undefined);
  HTMLElement.prototype.requestFullscreen = requestFullscreen;
  const { dialog } = renderViewer();
  fireEvent.change(within(dialog).getByRole("combobox", { name: /^View/ }), { target: { value: "raw" } });
  expect(await within(dialog).findByText("unavailable")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Fullscreen" }));
  expect(requestFullscreen).toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "f" });
  expect(requestFullscreen).toHaveBeenCalledTimes(2);
});

test("gallery lists outputs newest first, groups by character, filters and opens the viewer", async () => {
  stubCanvas();
  const onOpen = vi.fn();
  const mage = { asset: { id: "a2", name: "Kai Mage · idle", approvedRevisionId: null } as AssetView, revisions: [{ ...r1, id: "m1", assetId: "a2", status: "candidate", createdAt: "2026-12-10T20:00:00Z" } as RevisionView] };
  render(
    <I18nProvider locale="en">
      <GenerationGallery projectId="p" clips={[{ asset, revisions: [r1, r2] }, mage]} characters={["Kai Warrior"]} onOpen={onOpen} />
    </I18nProvider>,
  );
  const gallery = screen.getByRole("region", { name: "Generation gallery" });
  expect(within(gallery).getByText("3 outputs · 2 characters")).toBeTruthy();
  const cards = within(gallery).getAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"));
  expect(cards).toEqual(["Open Kai Warrior · flaming sword · E r2 in the viewer", "Open Kai Mage · idle r1 in the viewer", "Open Kai Warrior · flaming sword · E r1 in the viewer"]);
  // r1 and the mage revision (built from r1) each carry one warning.
  expect(within(gallery).getAllByText(/1 warning$/)).toHaveLength(2);

  fireEvent.click(within(gallery).getByRole("button", { name: "By character" }));
  expect(within(gallery).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Kai Warrior", "Kai Mage"]);
  fireEvent.change(within(gallery).getByRole("searchbox", { name: "Search outputs" }), { target: { value: "mage" } });
  expect(within(gallery).getAllByRole("button", { name: /^Open / })).toHaveLength(1);
  fireEvent.change(within(gallery).getByRole("combobox", { name: /^Status/ }), { target: { value: "approved" } });
  expect(within(gallery).getByText("Nothing matches the filter.")).toBeTruthy();
  fireEvent.change(within(gallery).getByRole("searchbox", { name: "Search outputs" }), { target: { value: "" } });
  fireEvent.click(within(gallery).getByRole("button", { name: /r2 in the viewer$/ }));
  expect(onOpen).toHaveBeenCalledWith("a1", "r2");
  await act(async () => new Promise((r) => setTimeout(r, 5)));
});

test("gallery explains when there are no outputs yet", () => {
  render(
    <I18nProvider locale="pt-BR">
      <GenerationGallery projectId="p" clips={[]} characters={[]} onOpen={vi.fn()} />
    </I18nProvider>,
  );
  expect(screen.getByText(/Nenhuma animação gerada ainda/)).toBeTruthy();
});
