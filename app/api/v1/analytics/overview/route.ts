import { apiRoute } from "@/lib/api/v1/route";
import { AnalyticsOverviewQuery } from "@/lib/api/v1/analytics-schemas";
import { loadOverview } from "@/lib/analytics/load";

/** GET /api/v1/analytics/overview — academy (or one group's) performance for a period. */
export const GET = apiRoute({ scope: "analytics:read" }, async (ctx) => {
  const q = ctx.query(AnalyticsOverviewQuery);
  return { data: await loadOverview(ctx.tenantId, q, new Date()) };
});
