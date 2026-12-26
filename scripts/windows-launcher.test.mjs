import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { promisify } from "node:util";

const exec = promisify(execFile);
const data = await mkdtemp(path.join(os.tmpdir(), "pixel-studio-launcher-"));
const env = { ...process.env, PIXEL_STUDIO_DATA_DIR: data };
const node = process.execPath;
const run = (...args) => exec(node, ["--import", "tsx", ...args], { env, timeout: 40_000, windowsHide: true });
const manage = (action) => run("scripts/windows-launcher.ts", action);
const status = async () => JSON.parse((await manage("status")).stdout);

try {
  await run("scripts/migrate.ts");
  assert.equal((await status()).managed, false);
  assert.deepEqual(JSON.parse((await manage("probe")).stdout), { mcpAvailable: true });
  assert.equal((await status()).managed, false, "a status probe leaves the worker stopped");
  await Promise.all([manage("start"), manage("start"), manage("start")]);
  const first = await status();
  assert.equal(first.managed, true);
  assert.equal(first.workers.length, 1);
  assert.deepEqual(first.queue, []);
  assert.match((await run("src/worker/main.ts")).stdout, /Another worker already owns/);
  await manage("restart");
  const second = await status();
  assert.equal(second.workers.length, 1);
  assert.notEqual(second.workers[0].id, first.workers[0].id);
  await manage("stop");
  assert.equal((await status()).managed, false);
  assert.deepEqual((await status()).workers, []);
  await manage("stop");
  // A scheduled job exercises discovery and queue reporting without running a provider.
  const db = new DatabaseSync(path.join(data, "studio.sqlite"));
  try {
    db.exec(`
      INSERT INTO projects (id, name, created_at, updated_at)
      VALUES ('test', 'Launcher test', '2020-01-01', '2020-01-01');
      INSERT INTO jobs (id, project_id, kind, state, stage, idempotency_key, request_digest,
        request_json, max_attempts, next_run_at, created_at, updated_at)
      VALUES ('test', 'test', 'generation', 'queued', 'prepare', 'test',
        '${"0".repeat(64)}', '{}', 1, '9999-01-01', '2020-01-01', '2020-01-01');
    `);
  } finally {
    db.close();
  }
  const client = new Client({ name: "windows-launcher-regression", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: node, args: ["--import", "tsx", "src/mcp/main.ts"], cwd: process.cwd(),
      env: { ...env, PIXEL_STUDIO_MCP_PROBE: "0" }, stderr: "ignore",
    }));
    const deadline = Date.now() + 30_000;
    let automatic = await status();
    while (!automatic.workers.length && Date.now() < deadline) {
      await delay(250);
      automatic = await status();
    }
    assert.equal(automatic.managed, true);
    assert.equal(automatic.workers.length, 1);
    assert.equal(automatic.workers[0].job, null);
    assert.deepEqual(automatic.queue, [{ state: "queued", count: 1 }]);
  } finally {
    await client.close();
  }
  assert.equal((await status()).managed, true, "worker survives the MCP connection closing");
  await manage("stop");
  console.log("Passed: stdio probe, concurrent starts, direct duplicate, restart, graceful stop, queue status and detached MCP autostart");
} finally {
  try {
    if ((await status()).managed) await manage("stop");
  } finally {
    await rm(data, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
  }
}
