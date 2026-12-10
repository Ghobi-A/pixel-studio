import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createImage, encodePng, fillRect } from "../src/lib/media/png";

test("studio shell: dashboard, theme, collapsible sidebar, asset browser and playback transport", async ({ page }) => {
  const source = await realpath(await mkdtemp(path.join(tmpdir(), "pixel-studio-shell-")));
  try {
    const sheet = createImage(24, 16);
    fillRect(sheet, 0, 0, 8, 16, [220, 40, 60, 255]);
    fillRect(sheet, 8, 0, 8, 16, [40, 200, 60, 255]);
    fillRect(sheet, 16, 0, 8, 16, [40, 60, 220, 255]);
    await writeFile(path.join(source, "shell_scout.png"), encodePng(sheet));
    await writeFile(path.join(source, "shell_scout.json"), JSON.stringify({
      frame_width: 8, frame_height: 16, columns: 3, frame_count: 3,
      anchor: [4, 15], native_facing: "right", states: { dash: { start: 0, count: 3, fps: 6, loop: true } },
    }));

    // Dashboard: projects, a new-project form and quick actions; the status bar reports the provider.
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "Projects", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Quick actions" }).getByRole("link", { name: /Examples and templates/ })).toBeVisible();
    const status = page.getByRole("contentinfo", { name: "Studio status" });
    await expect(status.getByRole("status")).toHaveText("Provider ready");
    await expect(status).toContainText("Local workspace · Godot export");

    // Dark by default; light is remembered across reloads.
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", "dark");
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.reload();
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await expect(html).toHaveAttribute("data-theme", "dark");

    await page.getByRole("textbox", { name: "Project name", exact: true }).fill("Shell workshop");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/[^/?]+$/);
    const browser = page.getByRole("region", { name: "Asset browser" });
    await expect(browser.getByText("No assets yet.", { exact: true })).toBeVisible();

    // Import a sheet: the browser groups the base and its clip under the character, with thumbnails.
    await page.goto(`${page.url()}?view=library`);
    await page.getByRole("textbox", { name: "Absolute path" }).fill(source);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page.getByRole("button", { name: "Import selected (1)", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Imported characters" })).toBeVisible();
    await page.reload();
    await expect(browser.getByText("shell scout", { exact: true }).first()).toBeVisible();
    await expect(browser.getByRole("link", { name: /dash/ })).toBeVisible();
    await expect(browser.locator("img").first()).toHaveJSProperty("complete", true);
    await browser.getByRole("button", { name: "Characters", exact: true }).click();
    await expect(browser.getByRole("button", { name: "Characters", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(browser.getByRole("link", { name: /dash/ })).toHaveCount(0);
    await browser.getByRole("button", { name: "All", exact: true }).click();
    await browser.getByRole("searchbox", { name: "Search assets" }).fill("nothing-like-this");
    await expect(browser.getByText("No assets match the search.", { exact: true })).toBeVisible();
    await browser.getByRole("searchbox", { name: "Search assets" }).fill("DASH");
    await expect(browser.getByRole("link", { name: /dash/ })).toBeVisible();

    // Collapsing keeps destinations reachable by name and survives a reload.
    const workspace = page.getByRole("navigation", { name: "Project workspace" });
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect(browser).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute("aria-expanded", "false");
    await workspace.getByRole("link", { name: "Animation", exact: true }).click();
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(page.getByRole("region", { name: "Asset browser" })).toBeVisible();

    // Animation workbench: inspector on the right, transport steps through real frame thumbnails.
    await expect(page.getByRole("complementary", { name: "Inspector" }).getByRole("combobox", { name: "Approved base" })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Clips and review", exact: true }).click();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    const readout = page.locator(".anim-readout");
    await page.getByRole("button", { name: "frame-0", exact: true }).click();
    await expect(readout).toHaveText(/^Frame 1 of 3 · /);
    await expect(page.getByRole("button", { name: "frame-0", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Next frame" }).click();
    await expect(readout).toHaveText(/^Frame 2 of 3 · /);
    await expect(page.getByRole("button", { name: "frame-1", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Previous frame" }).click();
    await page.getByRole("button", { name: "Previous frame" }).click();
    await expect(readout).toHaveText(/^Frame 3 of 3 · /);
    const thumb = page.getByRole("button", { name: "frame-1", exact: true }).locator("canvas");
    await expect.poll(() => thumb.evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const [r, g, b, a] = canvas.getContext("2d")!.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
      return [r, g, b, a];
    })).toEqual([40, 200, 60, 255]);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
