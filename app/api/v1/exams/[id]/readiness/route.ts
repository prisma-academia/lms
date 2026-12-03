import { apiRoute } from "@/lib/api/v1/route";
import { findExam, paperAvailability, publishChecklist } from "@/lib/exams/admin";

/** GET /api/v1/exams/{id}/readiness — the publish checklist and what the paper can draw. */
export const GET = apiRoute<{ id: string }>({ scope: "exams:read" }, async (ctx) => {
  await findExam(ctx.tenantId, ctx.params.id);
  const availability = await paperAvailability(ctx.params.id);
  const checklist = await publishChecklist(ctx.tenantId, ctx.params.id, availability);
  return { data: { ready: !checklist.some((c) => c.level === "error"), checklist, availability } };
});
