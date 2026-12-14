import { apiRoute } from "@/lib/api/v1/route";
import { LearnerAnalyticsQuery } from "@/lib/api/v1/analytics-schemas";
import { loadLearnerDetail } from "@/lib/analytics/load";

/** GET /api/v1/analytics/learners/{id} — one learner across their courses, quizzes, exams and assignments. */
export const GET = apiRoute<{ id: string }>({ scope: "analytics:read" }, async (ctx) => {
  const q = ctx.query(LearnerAnalyticsQuery);
  return { data: await loadLearnerDetail(ctx.tenantId, ctx.params.id, q, new Date()) };
});
