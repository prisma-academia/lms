import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { WebhookEventListQuery, webhookEventOut } from "@/lib/api/v1/admin-schemas";

/** GET /api/v1/developer/webhook-events — events written to the outbox (only those someone subscribed to). */
export const GET = apiRoute({ scope: "webhooks:manage" }, async (ctx) => {
  const q = ctx.query(WebhookEventListQuery);
  const rows = await prisma.webhookEvent.findMany({
    where: { tenantId: ctx.tenantId, ...sinceFilter(q, "createdAt"), ...(q.type ? { type: q.type } : {}) },
    include: { _count: { select: { deliveries: true } } },
    ...pageArgs(q, "createdAt"),
  });
  return page(rows, q, webhookEventOut);
});
