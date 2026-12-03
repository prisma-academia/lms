import { apiRoute } from "@/lib/api/v1/route";
import { ExamCourseLink, examSettingsOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { setExamCourse } from "@/lib/exams/service";

/** POST /api/v1/exams/{id}/course — tie the exam to a course, or (null) make it standalone. */
export const POST = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const { courseId } = ctx.json(ExamCourseLink);
  const exam = await setExamCourse(apiKeyActor(ctx), ctx.params.id, courseId);
  return { data: examSettingsOut(exam) };
});
