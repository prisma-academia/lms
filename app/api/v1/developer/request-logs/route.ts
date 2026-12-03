import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { RequestLogListQuery, requestLogOut } from "@/lib/api/v1/admin-schemas";

/**
 * GET /api/v1/developer/request-logs — this key's own recent requests (REST
 * and MCP). Logs are written just after each response, so the call you are
 * making now is not in its own result.
 */
export const GET = apiRoute({ scope: "webhooks:manage" }, async (ctx) => {
  const q = ctx.query(RequestLogListQuery);
  const rows = await prisma.apiRequestLog.findMany({
    where: {
      tenantId: ctx.tenantId,
      apiKeyId: ctx.key.keyId,
      ...sinceFilter(q, "createdAt"),
      ...(q.status !== undefined ? { status: q.status } : q.errors_only === "true" ? { status: { gte: 400 } } : {}),
      ...(q.transport ? { transport: q.transport } : {}),
      ...(q.path_prefix ? { path: { startsWith: q.path_prefix } } : {}),
    },
    ...pageArgs(q, "createdAt"),
  });
  return page(rows, q, requestLogOut);
});
