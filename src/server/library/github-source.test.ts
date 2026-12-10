import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { githubRepository } from "./github-source";

afterEach(() => vi.unstubAllGlobals());

test("reads a public branch using a pinned Git object and excludes links and submodules", async () => {
  const commit = "a".repeat(40);
  const bytes = "abc";
  const sha = createHash("sha1").update("blob 3\0abc").digest("hex");
  const file = { path: "assets/hero.png", type: "blob", mode: "100644", sha, size: 3 };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ default_branch: "feature/cast" }))
    .mockResolvedValueOnce(Response.json({ object: { type: "commit", sha: commit } }))
    .mockResolvedValueOnce(Response.json({ truncated: false, tree: [
      file, { ...file, path: "assets/link.png", mode: "120000" }, { ...file, path: "assets/vendor", type: "commit", mode: "160000" },
    ] }))
    .mockResolvedValueOnce(new Response(bytes))
    .mockResolvedValueOnce(new Response("bad"));
  vi.stubGlobal("fetch", fetch);
  const snapshot = await githubRepository("https://github.com/EXAMPLE/cast.git", "assets", "", true);
  expect(snapshot).toMatchObject({ branch: "feature/cast", commit, files: ["assets/hero.png"] });
  await expect(snapshot.read("assets/hero.png", 2)).rejects.toMatchObject({ code: "validation_failed" });
  expect((await snapshot.read("assets/hero.png", 3)).toString()).toBe(bytes);
  await expect(snapshot.read("assets/hero.png", 3)).rejects.toMatchObject({ code: "validation_failed" });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/example/cast",
    "https://api.github.com/repos/example/cast/git/ref/heads/feature/cast",
    `https://api.github.com/repos/example/cast/git/trees/${commit}?recursive=1`,
    `https://raw.githubusercontent.com/example/cast/${commit}/assets/hero.png`,
    `https://raw.githubusercontent.com/example/cast/${commit}/assets/hero.png`,
  ]);
  expect(fetch.mock.calls.every(([, options]) => options.redirect === "error" && !options.headers.Authorization)).toBe(true);
  expect(await githubRepository("https://github.com/example/cast", "assets", "", false)).toBe(snapshot);
});

test("rejects unsupported hosts and truncated inventories", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ object: { type: "commit", sha: "b".repeat(40) } }))
    .mockResolvedValueOnce(Response.json({ truncated: true, tree: [] }));
  vi.stubGlobal("fetch", fetch);
  await expect(githubRepository("https://github.com@localhost/example/cast", "assets", "main", true)).rejects.toMatchObject({ code: "validation_failed" });
  await expect(githubRepository("https://github.com/example/truncated", "assets", "main", true)).rejects.toMatchObject({
    messages: { en: expect.stringContaining("truncated") },
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});
