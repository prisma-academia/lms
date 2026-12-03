import { apiRoute } from "@/lib/api/v1/route";
import { apiKeyActor } from "@/lib/courses/actor";
import { removeExamSectionItem } from "@/lib/exams/service";

/** DELETE /api/v1/exams/{id}/sections/{sectionId}/items/{questionId} — the question stays in its bank. */
export const DELETE = apiRoute<{ id: string; sectionId: string; questionId: string }>({ scope: "exams:write" }, async (ctx) => {
  const removed = await removeExamSectionItem(apiKeyActor(ctx), ctx.params.id, ctx.params.sectionId, ctx.params.questionId);
  return { data: { removed } };
});
