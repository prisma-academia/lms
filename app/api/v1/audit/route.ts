import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { AuditListQuery, activityOut } from "@/lib/api/v1/admin-schemas";

/** GET /api/v1/audit — the academy's activity log, newest first by default. */
export const GET = apiRoute({ scope: "audit:read" }, async (ctx) => {
  const q = ctx.query(AuditListQuery);
  const prefix = q.action && /[.*]$/.test(q.action) ? q.action.replace(/\*$/, "") : null;
  const rows = await prisma.activityLog.findMany({
    where: {
      tenantId: ctx.tenantId,
      ...sinceFilter(q, "createdAt"),
      ...(q.since ? { AND: [{ createdAt: { gte: new Date(q.since) } }] } : {}),
      ...(q.action ? (prefix ? { action: { startsWith: prefix } } : { action: q.action }) : {}),
      ...(q.actor_type ? { actorType: q.actor_type } : {}),
      ...(q.actor_id ? { actorId: q.actor_id } : {}),
      ...(q.target_type ? { targetType: q.target_type } : {}),
      ...(q.target_id ? { targetId: q.target_id } : {}),
    },
    ...pageArgs(q, "createdAt"),
  });
  return page(rows, q, activityOut);
});
