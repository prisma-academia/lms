import { randomBytes } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateKey } from "@/lib/api/v1/pipeline";
import { prismaStore } from "@/lib/api/v1/route";
import { createMcpServer } from "@/lib/mcp/server";
import { logger } from "@/lib/logger";

/**
 * The academy's MCP server (Streamable HTTP, stateless, JSON responses).
 *
 *   https://<academy>.<domain>/api/mcp   Authorization: Bearer plms_live_…
 *
 * The API key decides the academy and the tools (by scope). Each tool call is
 * run through the /api/v1 handler, so it is rate limited, audited and logged
 * exactly like the REST call (with transport "mcp").
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** wait_for_media holds a call for up to ~50 s. */
export const maxDuration = 60;

function jsonRpcError(status: number, code: number, message: string, headers?: Record<string, string>) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...(headers ?? {}) },
  });
}

export async function POST(request: Request): Promise<Response> {
  const requestId = `mcp_${randomBytes(12).toString("base64url")}`;
  const auth = await authenticateKey(prismaStore, request, new Date(), requestId);
  if (!auth.ok) {
    const f = auth.failure;
    return jsonRpcError(f.status, -32001, `${f.code}: ${f.message}`, {
      ...(f.headers ?? {}),
      ...(f.status === 401 && !f.headers?.["www-authenticate"] ? { "www-authenticate": 'Bearer realm="mcp"' } : {}),
    });
  }

  const server = createMcpServer(request, auth.key);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (err) {
    logger.error({ err, requestId }, "mcp_request_failed");
    return jsonRpcError(500, -32603, "Internal error.");
  }
}

/** No server-initiated stream in stateless mode. */
export async function GET(): Promise<Response> {
  return jsonRpcError(405, -32000, "Method not allowed. This MCP server is stateless: POST JSON-RPC requests.", { allow: "POST" });
}

export async function DELETE(): Promise<Response> {
  return jsonRpcError(405, -32000, "Method not allowed: there are no sessions to end.", { allow: "POST" });
}
