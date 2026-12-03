import { apiRoute } from "@/lib/api/v1/route";
import { quizOut } from "@/lib/api/v1/content";
import { deleteQuiz, getQuizWithQuestions, QuizPatchInput, updateQuiz } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/quizzes/{id} — with its questions (including answer keys). */
export const GET = apiRoute<{ id: string }>({ scope: "assessments:read" }, async (ctx) => {
  return { data: quizOut(await getQuizWithQuestions(ctx.tenantId, ctx.params.id)) };
});

/** PATCH /api/v1/quizzes/{id} */
export const PATCH = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  const quiz = await updateQuiz(apiKeyActor(ctx), ctx.params.id, ctx.json(QuizPatchInput));
  return { data: quizOut(quiz) };
});

/** DELETE /api/v1/quizzes/{id} — the questions stay in their bank. */
export const DELETE = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  await deleteQuiz(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
