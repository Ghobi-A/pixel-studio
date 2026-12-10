import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createImage, encodePng, fillRect } from "../src/lib/media/png";

test("imports a local sheet, inspects an animation frame and reuses it as a base", async ({ page }) => {
  const source = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-studio-sheets-")));
  try {
    const sheet = createImage(36, 24);
    fillRect(sheet, 0, 0, 18, 24, [220, 40, 60, 255]);
    fillRect(sheet, 18, 0, 18, 24, [40, 200, 60, 255]);
    await writeFile(path.join(source, "kai_guardian.png"), encodePng(sheet));
    await writeFile(path.join(source, "kai_guardian.json"), JSON.stringify({
      frame_width: 18, frame_height: 24, columns: 2, frame_count: 2,
      anchor: [9, 22], native_facing: "right", states: { strike: { start: 0, count: 2, fps: 6, loop: true } },
    }));
    await page.goto("/");
    await page.getByRole("textbox", { name: "Project name", exact: true }).fill("Repository import workshop");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/[^/]+$/);
    await page.goto(`${page.url()}?view=library`);
    await page.getByRole("textbox", { name: "Absolute path" }).fill(source);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByText(/New · 18 × 24 · strike/)).toBeVisible();
    await page.getByRole("button", { name: "View sheet" }).click();
    await expect(page.getByRole("img", { name: "kai_guardian.png" })).toBeVisible();
    await page.getByRole("button", { name: "Import selected (1)", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Imported characters" })).toBeVisible();
    await page.getByRole("button", { name: "frame-1", exact: true }).click();
    const canvas = page.locator(".anim-player .anim-stage canvas");
    await expect.poll(() => canvas.evaluate((element) =>
      Array.from((element as HTMLCanvasElement).getContext("2d")!.getImageData(2, 2, 1, 1).data),
    )).toEqual([40, 200, 60, 255]);
    await page.getByRole("button", { name: "Save paused frame as character base" }).click();
    await expect(page.getByText("Frame saved as an approved character base.")).toBeVisible();
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
