import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { ListQuery } from "@/lib/api/v1/schemas";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { quizOut } from "@/lib/api/v1/content";
import { createQuiz, QuizCreateInput } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/quizzes */
export const GET = apiRoute({ scope: "assessments:read" }, async (ctx) => {
  const q = ctx.query(ListQuery);
  const rows = await prisma.quiz.findMany({
    where: { tenantId: ctx.tenantId, ...sinceFilter(q, "updatedAt") },
    include: { _count: { select: { questions: true } } },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, quizOut);
});

/** POST /api/v1/quizzes — then PUT /quizzes/{id}/questions and attach it to a QUIZ lesson. */
export const POST = apiRoute({ scope: "assessments:write" }, async (ctx) => {
  const quiz = await createQuiz(apiKeyActor(ctx), ctx.json(QuizCreateInput));
  return { data: quizOut(quiz), status: 201 };
});
