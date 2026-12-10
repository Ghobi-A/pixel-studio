import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Studio } from "@/server/studio";
import { createMcpServer } from "./server";

/**
 * Streamable HTTP transport, stateless: each POST gets a fresh server and
 * transport. Binds to loopback only and always requires a bearer token; Host
 * and Origin are checked against loopback (DNS-rebinding protection). To reach
 * it from a hosted client, put an authenticated tunnel in front (see
 * docs/mcp.md) — never expose this port directly.
 */

export interface HttpOptions {
  port: number;
  host?: "127.0.0.1" | "::1" | "localhost";
  token: string;
  /** Extra Host header values accepted (e.g. the hostname a local tunnel connector forwards). */
  allowedHosts?: string[];
}

const MIN_TOKEN = 24;

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function deny(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...extra }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }));
}

export async function startHttp(studio: Studio, opts: HttpOptions): Promise<Server> {
  if (opts.token.length < MIN_TOKEN) throw new Error(`PIXEL_STUDIO_MCP_TOKEN must be at least ${MIN_TOKEN} characters`);
  const host = opts.host ?? "127.0.0.1";
  const hosts = new Set(opts.allowedHosts ?? []);
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/mcp") return deny(res, 404, "Not found");
    if (!hosts.has(req.headers.host ?? "")) return deny(res, 403, "Host not allowed");
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) return deny(res, 403, "Origin not allowed");
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), opts.token)) return deny(res, 401, "Unauthorized", { "www-authenticate": 'Bearer realm="pixel-studio"' });
    if (req.method !== "POST") return deny(res, 405, "Method not allowed (stateless server: POST only)", { allow: "POST" });
    const mcp = createMcpServer(studio);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) deny(res, 500, err instanceof Error ? err.message : "Internal error");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => {
      const port = (server.address() as { port: number }).port;
      for (const h of ["127.0.0.1", "localhost", "[::1]"]) hosts.add(`${h}:${port}`);
      resolve(server);
    });
  });
}
