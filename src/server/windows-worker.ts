import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { REPO_ROOT, type StudioPaths } from "./config";

function workerPipe(paths: StudioPaths) {
  const dir = realpathSync.native(paths.dataDir).toLowerCase();
  const key = createHash("sha256").update(dir).digest("hex");
  return `\\\\.\\pipe\\pixel-studio-worker-${key}`;
}

export async function lockWindowsWorker(paths: StudioPaths) {
  const address = workerPipe(paths);
  // This named pipe is only a mutex. It accepts no commands and carries no data.
  const server = createServer((socket) => socket.destroy());
  return new Promise<typeof server | null>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(null);
      else reject(error);
    });
    server.listen(address, () => resolve(server));
  });
}

export function managedWorkerPresent(paths: StudioPaths): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const client = createConnection(workerPipe(paths));
    client.once("connect", () => { client.destroy(); resolve(true); });
    client.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
    client.setTimeout(1500, () => client.destroy(new Error("Worker mutex probe timed out")));
  });
}

export function readWorkerStatus(paths: StudioPaths) {
  const db = new DatabaseSync(paths.database, { readOnly: true, timeout: 1500 });
  try {
    const workers = db.prepare(
      "SELECT worker_id AS id, pid, last_seen_at AS heartbeat, current_job_id AS job FROM worker_heartbeats",
    ).all() as { id: string; pid: number; heartbeat: string; job: string | null }[];
    const live = workers.filter(({ id, pid, heartbeat }) => {
      if (!id.startsWith("win-worker-") && Date.now() - Date.parse(heartbeat) >= 15_000) return false;
      try { process.kill(pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    });
    const queue = db.prepare(
      "SELECT state, count(*) AS count FROM jobs WHERE kind = 'generation' GROUP BY state",
    ).all();
    return { workers: live, queue };
  } finally {
    db.close();
  }
}

export function workerStopFile(paths: StudioPaths, id: string) {
  if (!/^win-worker-\d+-[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid managed worker ID");
  return path.join(paths.dataDir, "windows-runtime", `${id}.stop`);
}

export async function spawnWindowsTask(paths: StudioPaths, log: string, args: string[]) {
  const runtime = path.join(paths.dataDir, "windows-runtime");
  mkdirSync(runtime, { recursive: true });
  const fd = openSync(path.join(runtime, `${log}.log`), "a");
  try {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, PIXEL_STUDIO_DATA_DIR: paths.dataDir },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
}

export async function ensureWindowsWorker(paths: StudioPaths) {
  if (await managedWorkerPresent(paths) || readWorkerStatus(paths).workers.length) return;
  await spawnWindowsTask(paths, "worker", ["--import", "tsx", "src/worker/main.ts"]);
}
