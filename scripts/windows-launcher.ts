import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, loadDotEnv, REPO_ROOT } from "../src/server/config";
import { ensureWindowsWorker, managedWorkerPresent, readWorkerStatus, spawnWindowsTask, workerStopFile } from "../src/server/windows-worker";

loadDotEnv();
const { paths } = loadConfig();
const action = process.argv[2] ?? "status";
const status = readWorkerStatus.bind(null, paths);

async function waitFor(check: () => Promise<boolean>, message: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function start() {
  await ensureWindowsWorker(paths);
  await waitFor(async () => status().workers.some((worker) => Date.now() - Date.parse(worker.heartbeat) < 15_000),
    "Worker did not become healthy. See windows-runtime/worker.log in the Pixel Studio data directory.");
}

async function stop() {
  const managed = await managedWorkerPresent(paths);
  if (!managed) {
    if (status().workers.length) throw new Error("A legacy worker is running. Stop it from the terminal that originally launched it.");
    return;
  }
  await waitFor(async () => status().workers.some((worker) => worker.id.startsWith("win-worker-")) ||
    !(await managedWorkerPresent(paths)), "Worker is still starting. Try again once its heartbeat appears.");
  const worker = status().workers.find(({ id }) => id.startsWith("win-worker-"));
  if (worker) {
    const request = workerStopFile(paths, worker.id);
    mkdirSync(path.dirname(request), { recursive: true });
    writeFileSync(request, "");
  }
  await waitFor(async () => !(await managedWorkerPresent(paths)), "Worker is still finishing its current job. The shutdown request stays active.", 120_000);
}

async function probeMcp() {
  const client = new Client({ name: "pixel-studio-windows-launcher", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/mcp/main.ts"],
    cwd: REPO_ROOT,
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      PIXEL_STUDIO_DATA_DIR: paths.dataDir, PIXEL_STUDIO_MCP_PROBE: "1" },
    stderr: "ignore",
  });
  try {
    await client.connect(transport, { timeout: 8000 });
    const result = await client.listTools({}, { timeout: 5000 });
    return result.tools.some(({ name }) => name === "list_projects");
  } finally {
    await client.close();
  }
}

async function openWeb() {
  const port = Number(process.env.PIXEL_STUDIO_WEB_PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PIXEL_STUDIO_WEB_PORT");
  const url = `http://127.0.0.1:${port}`;
  const healthy = async () => {
    try {
      const response = await fetch(`${url}/api/v1/health`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return false;
      const health = await response.json() as { storage?: { dataDir: string } };
      if (health.storage?.dataDir.toLowerCase() === paths.dataDir.toLowerCase()) return true;
      throw new Error("Port is already serving a different site or Pixel Studio data directory.");
    } catch (error) {
      if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) return false;
      throw error;
    }
  };
  if (!(await healthy())) {
    await spawnWindowsTask(paths, "web", ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)]);
    await waitFor(healthy, "The local web GUI did not become available. See windows-runtime/web.log in the Pixel Studio data directory.");
  }
  if (action === "web") {
    const result = spawnSync("cmd.exe", ["/d", "/c", "start", "", url], { windowsHide: true });
    if (result.error || result.status !== 0) throw new Error("Could not open the default browser.");
  }
  console.log(url);
}

switch (action) {
  case "status": {
    const snapshot = status();
    console.log(JSON.stringify({ ...snapshot, managed: await managedWorkerPresent(paths) }));
    break;
  }
  case "probe": console.log(JSON.stringify({ mcpAvailable: await probeMcp() })); break;
  case "start": await start(); break;
  case "stop": await stop(); break;
  case "restart": await stop(); await start(); break;
  case "web":
  case "web-check": await openWeb(); break;
  default: throw new Error(`Unknown launcher action: ${action}`);
}
