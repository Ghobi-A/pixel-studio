import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createImage, encodePng, readPngInfo, type RgbaImage, setPixel } from "../src/lib/media/png";

/**
 * High-resolution review workflow: a 256×224 repository base, a sheet-route generation from a local fake image
 * server (OpenRouter shape, offline, no credits), then comparison and non-destructive reprocessing in the browser.
 * The worker reads the fake key from PIXEL_STUDIO_E2E_IMAGE_KEY, set by playwright.config.ts.
 */

const CELL: [number, number] = [256, 224];

/** Painted-style figure: a gradient body with a provider matte (252) and a semi-transparent glow column. */
function figure(img: RgbaImage, fx: number, ground: number, height: number, width: number) {
  const top = ground - height;
  for (let y = top; y < ground; y++) {
    for (let x = fx - width / 2; x < fx + width / 2; x++) {
      const [t, u] = [(y - top) / height, (x - (fx - width / 2)) / width];
      setPixel(img, x, y, [Math.round(60 + 150 * t), Math.round(40 + 120 * u), Math.round(150 - 80 * t), 252]);
    }
  }
  for (let y = top + height / 4; y < top + height / 2; y++) for (let x = fx + width / 2; x < fx + width / 2 + width / 4; x++) setPixel(img, x, y, [255, 170, 40, 128]);
}

function providerSheet(): Uint8Array {
  const img = createImage(CELL[0] * 3, CELL[1] * 2);
  for (let i = 0; i < 6; i++) figure(img, (i % 3) * CELL[0] + 120 + i * 2, (Math.floor(i / 3) + 1) * CELL[1] - 10, 150, 40);
  return encodePng(img);
}

test("compares a high-resolution clip and republishes it with native detail without a provider call", async ({ page }) => {
  test.setTimeout(120_000);
  const sheet = Buffer.from(providerSheet()).toString("base64");
  let providerCalls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) void _;
    providerCalls++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: sheet }], usage: { cost: 0.01 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const source = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-studio-hd-")));
  try {
    const base = createImage(...CELL);
    figure(base, 124, 216, 150, 40);
    await writeFile(path.join(source, "kai_warrior.png"), encodePng(base));
    await writeFile(path.join(source, "kai_warrior.json"), JSON.stringify({
      frame_width: CELL[0], frame_height: CELL[1], columns: 1, frame_count: 1,
      anchor: [123.5, 216], native_facing: "right", states: { idle: { start: 0, count: 1, fps: 6, loop: true } },
    }));
    const created = await page.request.post("/api/v1/projects", { data: { name: "HD review workshop" } });
    const projectId = ((await created.json()) as { project: { id: string } }).project.id;
    const profile = await page.request.post("/api/v1/settings/providers", {
      data: {
        id: "e2e-images", name: "Offline fake image route", transport: "openrouter_images", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
        secretRef: "PIXEL_STUDIO_E2E_IMAGE_KEY", model: "openai/gpt-image-1-mini", config: { maxReferences: 16, transparent: true, pricePerImageUsd: 0.01 },
      },
    });
    expect(profile.status()).toBe(201);

    // Repository base at its own 256×224 size.
    await page.goto(`/projects/${projectId}?view=library`);
    await page.getByRole("textbox", { name: "Absolute path" }).fill(source);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByText(/New · 256 × 224/)).toBeVisible();
    await page.getByRole("button", { name: /^Import selected/ }).click();
    await page.getByRole("button", { name: "frame-0", exact: true }).click();
    await page.getByRole("button", { name: "Save paused frame as character base" }).click();
    await expect(page.getByText("Frame saved as an approved character base.")).toBeVisible();

    // Before generation: the sheet route offers the processing modes and recommends native detail, without applying it.
    await page.goto(`/projects/${projectId}/animation`);
    await page.getByRole("combobox", { name: "Profile" }).selectOption("e2e-images");
    await page.getByRole("combobox", { name: "Direction" }).selectOption("E");
    await page.getByRole("button", { name: "Free text", exact: true }).click();
    const mode = page.getByRole("combobox", { name: "Processing", exact: true });
    await expect(mode).toHaveValue("automatic");
    await expect(page.getByText(/Recommended: Preserve native detail/)).toBeVisible();
    await page.getByRole("textbox", { name: /Describe the motion/ }).fill("flaming sword attack");
    await page.getByRole("spinbutton", { name: "Frames" }).fill("6");
    await page.getByRole("button", { name: "Generate", exact: true }).click();
    await expect.poll(async () => {
      const jobs = (await (await page.request.get(`/api/v1/projects/${projectId}/jobs`)).json()) as { jobs: { state: string }[] };
      return jobs.jobs.map((j) => j.state);
    }, { timeout: 60_000 }).toContain("succeeded");
    expect(providerCalls).toBe(1);

    // Review: reference, raw sheet and processed sheet at their real sizes.
    await page.getByRole("button", { name: "Clips and review", exact: true }).click();
    const review = page.getByRole("region", { name: "Compare and reprocess" });
    await expect(review).toBeVisible({ timeout: 20_000 });
    await expect(review.getByRole("img", { name: "Base reference" })).toBeVisible();
    await expect(review.getByText("768×448 px")).toBeVisible();
    await expect(review.getByRole("link", { name: "Download original sheet" })).toHaveAttribute("download", /-raw\.png$/);
    await expect.poll(() => review.getByRole("img", { name: "Raw provider sheet" }).evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([768, 448]);
    await expect(review.getByRole("button", { name: /f01 · 120 ms/ })).toBeVisible();

    // Native × strict comparison is a preview only.
    await review.getByRole("button", { name: "Compare native detail × strict pixel art" }).click();
    await expect(review.getByText("Preview · Preserve native detail")).toBeVisible();
    await expect(review.getByText("Preview · Strict pixel art")).toBeVisible();

    // Publish native detail as a new candidate; the source revision stays.
    await review.getByRole("combobox", { name: "Processing", exact: true }).selectOption("native_detail");
    await review.getByRole("button", { name: "Publish as new candidate" }).click();
    await expect(page.getByText("Revision r2 published as a candidate; the original is untouched.")).toBeVisible();
    await expect(page.getByRole("button", { name: /r1$/ })).toBeVisible();
    await expect(page.getByText(/Reprocess \(no provider call\) · Preserve native detail/)).toBeVisible();
    await expect(review.getByText(/^Detected grid: grid reduction skipped \(native detail\)/)).toBeVisible();

    // Restore the automatic revision as a third candidate; history keeps all three.
    await review.getByRole("button", { name: "Restore as new candidate" }).click();
    await expect(page.getByText("Revision r3 published from the restored one.")).toBeVisible();
    await expect(review.getByText(/r2 · reprocess_animation · Preserve native detail/)).toBeVisible();
    await expect(review.getByText(/r1 · animate_text · Automatic/)).toBeVisible();
    expect(providerCalls).toBe(1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(source, { recursive: true, force: true });
  }
});

test("opens a finished generation from the job panel in the artwork viewer and inspects it", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const sheet = Buffer.from(providerSheet()).toString("base64");
  let providerCalls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) void _;
    providerCalls++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: sheet }], usage: { cost: 0.01 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const source = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-studio-viewer-")));
  try {
    const base = createImage(...CELL);
    figure(base, 124, 216, 150, 40);
    await writeFile(path.join(source, "kai_warrior.png"), encodePng(base));
    await writeFile(path.join(source, "kai_warrior.json"), JSON.stringify({
      frame_width: CELL[0], frame_height: CELL[1], columns: 1, frame_count: 1,
      anchor: [123.5, 216], native_facing: "right", states: { idle: { start: 0, count: 1, fps: 6, loop: true } },
    }));
    const created = await page.request.post("/api/v1/projects", { data: { name: "Viewer workshop" } });
    const projectId = ((await created.json()) as { project: { id: string } }).project.id;
    await page.request.post("/api/v1/settings/providers", {
      data: {
        id: "e2e-viewer", name: "Offline fake image route", transport: "openrouter_images", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
        secretRef: "PIXEL_STUDIO_E2E_IMAGE_KEY", model: "openai/gpt-image-1-mini", config: { maxReferences: 16, transparent: true, pricePerImageUsd: 0.01 },
      },
    });
    await page.goto(`/projects/${projectId}?view=library`);
    await page.getByRole("textbox", { name: "Absolute path" }).fill(source);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page.getByRole("button", { name: /^Import selected/ }).click();
    await page.getByRole("button", { name: "frame-0", exact: true }).click();
    await page.getByRole("button", { name: "Save paused frame as character base" }).click();
    await expect(page.getByText("Frame saved as an approved character base.")).toBeVisible();

    await page.goto(`/projects/${projectId}/animation`);
    // The imported idle clip is already an output, so the page opens on the gallery.
    await expect(page.getByRole("button", { name: "Gallery", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("region", { name: "Generation gallery" }).getByRole("button", { name: /^Open .*idle.* r1 in the viewer$/ })).toBeVisible();
    await page.getByRole("combobox", { name: "Profile" }).selectOption("e2e-viewer");
    await page.getByRole("combobox", { name: "Direction" }).selectOption("E");
    await page.getByRole("button", { name: "Free text", exact: true }).click();
    await page.getByRole("textbox", { name: /Describe the motion/ }).fill("flaming sword attack");
    await page.getByRole("spinbutton", { name: "Frames" }).fill("6");
    await page.getByRole("button", { name: "Generate", exact: true }).click();

    // The finished job links straight to its output, without changing tabs.
    await page.getByRole("button", { name: "View result" }).click({ timeout: 60_000 });
    const viewer = page.getByRole("dialog", { name: /· r1$/ });
    await expect(viewer).toBeVisible();
    const art = viewer.getByRole("img", { name: /^Artwork: Processed animation · r1/ });
    // Fits the large stage instead of a tiny 1× preview, and draws native pixels 1:1.
    await expect.poll(async () => Number(await art.getAttribute("data-zoom"))).toBeGreaterThanOrEqual(2);
    await expect.poll(() => art.evaluate((c: HTMLCanvasElement) => [c.width, c.height])).toEqual(CELL);
    await expect(viewer.getByText("flaming sword attack", { exact: true })).toBeVisible();

    // Viewing modes at their real sizes.
    const mode = viewer.getByRole("combobox", { name: /^View/ });
    const canvasSize = (name: RegExp) => viewer.getByRole("img", { name }).evaluate((c: HTMLCanvasElement) => [c.width, c.height]);
    await mode.selectOption("raw");
    await expect.poll(() => canvasSize(/Raw generated image/)).toEqual([768, 448]);
    await mode.selectOption("sheet");
    await expect.poll(() => canvasSize(/Processed sprite sheet/)).toEqual([CELL[0] * 6, CELL[1]]);
    await mode.selectOption("reference");
    await expect.poll(() => canvasSize(/Character reference/)).toEqual(CELL);
    await mode.selectOption("frame");

    // Zoom, pan, background and filtering are display-only.
    await viewer.getByRole("button", { name: "Actual size (1:1)" }).click();
    await expect(art).toHaveAttribute("data-zoom", "1");
    await viewer.getByRole("button", { name: "Zoom in" }).click();
    await expect(art).toHaveAttribute("data-zoom", "1.5");
    const pane = viewer.locator(".viewer-pane").first();
    const box = (await pane.boundingBox())!;
    await page.mouse.move(box.x + 100, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + 160, box.y + 130, { steps: 4 });
    await page.mouse.up();
    await expect(viewer.locator(".viewer-art").first()).toHaveAttribute("style", /translate\(60px, 30px\) scale\(1\.5\)/);
    await viewer.getByRole("button", { name: "Fit" }).click();
    await expect.poll(async () => Number(await art.getAttribute("data-zoom"))).toBeGreaterThanOrEqual(2);
    await viewer.getByRole("combobox", { name: /^Background/ }).selectOption("black");
    await expect(pane).toHaveClass(/viewer-bg-black/);
    await viewer.getByRole("combobox", { name: /^Preview filtering/ }).selectOption("smooth");
    await expect(art).toHaveClass(/viewer-smooth/);
    await expect.poll(() => art.evaluate((c: HTMLCanvasElement) => [c.width, c.height])).toEqual(CELL);

    // Timeline stepping and overlays.
    await viewer.getByRole("button", { name: /^Frame f03,/ }).click();
    await expect(viewer.getByText(/^Frame 3\/6 · f03/)).toBeVisible();
    await viewer.getByRole("button", { name: "Next frame" }).click();
    await expect(viewer.getByText(/^Frame 4\/6 · f04/)).toBeVisible();
    await viewer.getByRole("checkbox", { name: "Bounding box" }).check();
    await expect(viewer.getByTestId("viewer-bbox")).toHaveCount(1);

    // Side by side: processed × raw frame, sharing zoom and the current frame.
    await viewer.getByRole("checkbox", { name: "Compare side by side" }).check();
    const rawPane = viewer.getByRole("img", { name: /^Artwork: Raw frame · r1/ });
    await expect(rawPane).toBeVisible();
    await expect.poll(async () => (await rawPane.getAttribute("data-zoom")) === (await art.getAttribute("data-zoom"))).toBe(true);
    await expect(viewer.getByText(/^Frame 4\/6/)).toBeVisible();

    // Downloads: the current frame is byte-for-byte the stored frame's pixels; the GIF is an animated preview.
    const [framePng] = await Promise.all([page.waitForEvent("download"), viewer.getByRole("button", { name: "Current frame (PNG)" }).click()]);
    expect(framePng.suggestedFilename()).toMatch(/-r1-f04\.png$/);
    const frameBytes = await readFile((await framePng.path())!);
    expect(readPngInfo(new Uint8Array(frameBytes))).toMatchObject({ width: CELL[0], height: CELL[1] });
    const [gif] = await Promise.all([page.waitForEvent("download"), viewer.getByRole("button", { name: "Animated preview (GIF)" }).click()]);
    expect(gif.suggestedFilename()).toMatch(/-r1-preview\.gif$/);
    const gifBytes = await readFile((await gif.path())!);
    expect(gifBytes.subarray(0, 6).toString("latin1")).toBe("GIF89a");
    expect([gifBytes.readUInt16LE(6), gifBytes.readUInt16LE(8)]).toEqual(CELL);
    await expect(viewer.getByRole("link", { name: "Original image (raw)" })).toHaveAttribute("download", /-r1-raw\.png$/);

    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();

    // Back on the gallery after a reload; a card opens the same viewer.
    await page.reload();
    await expect(page.getByRole("button", { name: "Gallery", exact: true })).toHaveAttribute("aria-pressed", "true");
    const gallery = page.getByRole("region", { name: "Generation gallery" });
    await gallery.getByRole("button", { name: "By character" }).click();
    await expect(gallery.getByRole("heading", { name: "kai warrior · idle · frame-0" })).toBeVisible();
    await gallery.getByRole("button", { name: /^Open .*flaming_sword_attack · E r1 in the viewer$/ }).click();
    await expect(page.getByRole("dialog", { name: /· r1$/ })).toBeVisible();
    await page.getByRole("button", { name: "Close viewer" }).click();
    expect(providerCalls).toBe(1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(source, { recursive: true, force: true });
  }
});
