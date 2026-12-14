import { apiRoute } from "@/lib/api/v1/route";
import { LearnerAnalyticsListQuery } from "@/lib/api/v1/analytics-schemas";
import { loadLearnerList } from "@/lib/analytics/load";

/** GET /api/v1/analytics/learners — one row per learner with risk, sorted by a computed figure (offset cursor). */
export const GET = apiRoute({ scope: "analytics:read" }, async (ctx) => {
  const q = ctx.query(LearnerAnalyticsListQuery);
  return await loadLearnerList(ctx.tenantId, q, new Date());
});
