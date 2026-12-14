import { apiRoute } from "@/lib/api/v1/route";
import { CourseAnalyticsQuery } from "@/lib/api/v1/analytics-schemas";
import { loadCourseDetail } from "@/lib/analytics/load";

/** GET /api/v1/analytics/courses/{id} — one course: summary, lesson funnel, quizzes, weekly series, at-risk count. */
export const GET = apiRoute<{ id: string }>({ scope: "analytics:read" }, async (ctx) => {
  const q = ctx.query(CourseAnalyticsQuery);
  return { data: await loadCourseDetail(ctx.tenantId, ctx.params.id, q, new Date()) };
});
