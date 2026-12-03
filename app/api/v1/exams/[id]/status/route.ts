import { apiRoute } from "@/lib/api/v1/route";
import { ExamStatusChange, examSettingsOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { setExamStatus } from "@/lib/exams/service";

/** POST /api/v1/exams/{id}/status — unpublish (DRAFT), close or archive. */
export const POST = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(ExamStatusChange);
  const exam = await setExamStatus(apiKeyActor(ctx), ctx.params.id, body);
  return { data: examSettingsOut(exam) };
});
