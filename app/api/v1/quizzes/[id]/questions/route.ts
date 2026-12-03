import { apiRoute } from "@/lib/api/v1/route";
import { quizOut } from "@/lib/api/v1/content";
import { getQuizWithQuestions, QuizQuestionsInput, setQuizQuestions } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** PUT /api/v1/quizzes/{id}/questions — replace the quiz's question set (order = array order). */
export const PUT = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  await setQuizQuestions(apiKeyActor(ctx), ctx.params.id, ctx.json(QuizQuestionsInput));
  return { data: quizOut(await getQuizWithQuestions(ctx.tenantId, ctx.params.id)) };
});
