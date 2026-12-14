import { apiRoute } from "@/lib/api/v1/route";
import { CourseAnalyticsListQuery } from "@/lib/api/v1/analytics-schemas";
import { loadCourseList } from "@/lib/analytics/load";

/** GET /api/v1/analytics/courses — one row per course, sorted by a computed figure (offset cursor). */
export const GET = apiRoute({ scope: "analytics:read" }, async (ctx) => {
  const q = ctx.query(CourseAnalyticsListQuery);
  return await loadCourseList(ctx.tenantId, q, new Date());
});
