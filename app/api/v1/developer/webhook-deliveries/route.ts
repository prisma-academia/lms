import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { WebhookDeliveryListQuery, webhookDeliveryOut } from "@/lib/api/v1/admin-schemas";

/** GET /api/v1/developer/webhook-deliveries — delivery attempts per endpoint, with the last response. */
export const GET = apiRoute({ scope: "webhooks:manage" }, async (ctx) => {
  const q = ctx.query(WebhookDeliveryListQuery);
  const rows = await prisma.webhookDelivery.findMany({
    where: {
      tenantId: ctx.tenantId,
      ...sinceFilter(q, "updatedAt"),
      ...(q.event_id ? { eventId: q.event_id } : {}),
      ...(q.endpoint_id ? { endpointId: q.endpoint_id } : {}),
      ...(q.status ? { status: q.status } : {}),
    },
    select: {
      id: true,
      eventId: true,
      endpointId: true,
      status: true,
      attempt: true,
      nextAttemptAt: true,
      lastAttemptAt: true,
      responseStatus: true,
      responseBody: true,
      errorMessage: true,
      durationMs: true,
      createdAt: true,
      updatedAt: true,
      event: { select: { type: true } },
      endpoint: { select: { url: true } },
    },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, webhookDeliveryOut);
});
