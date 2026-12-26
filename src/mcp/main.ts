import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadDotEnv } from "@/server/config";
import { openStudio } from "@/server/studio";
import { ensureWindowsWorker } from "@/server/windows-worker";
import { startHttp } from "./http";
import { createMcpServer } from "./server";

/**
 * Pixel Studio MCP server.
 *
 *   npm run mcp                 # stdio (Codex, Claude Code, other local clients)
 *   npm run mcp:http            # Streamable HTTP on 127.0.0.1:${PIXEL_STUDIO_MCP_PORT:-3333}/mcp
 *
 * Uses the same PIXEL_STUDIO_DATA_DIR as the web app and worker. stdout is
 * reserved for the protocol in stdio mode; logs go to stderr.
 */

loadDotEnv();
const mode = process.argv.includes("--http") ? "http" : "stdio";
const studio = openStudio();

if (mode === "stdio") {
  const wakeWorker = process.platform === "win32" && process.env.PIXEL_STUDIO_MCP_PROBE !== "1"
    ? () => ensureWindowsWorker(studio.config.paths).catch((error: unknown) => {
      console.error("Pixel Studio worker could not start:", error);
    })
    : undefined;
  const server = createMcpServer(studio, wakeWorker);
  await server.connect(new StdioServerTransport());
  if (studio.db.get("SELECT 1 FROM jobs WHERE state IN ('queued', 'running') LIMIT 1")) void wakeWorker?.();
  console.error(`pixel-studio MCP (stdio) ready · data ${studio.config.paths.dataDir}`);
} else {
  const token = process.env.PIXEL_STUDIO_MCP_TOKEN ?? "";
  const port = Number(process.env.PIXEL_STUDIO_MCP_PORT ?? 3333);
  const allowedHosts = (process.env.PIXEL_STUDIO_MCP_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  try {
    await startHttp(studio, { port, token, allowedHosts });
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
  console.error(`pixel-studio MCP (Streamable HTTP) on http://127.0.0.1:${port}/mcp · bearer token required · data ${studio.config.paths.dataDir}`);
}
