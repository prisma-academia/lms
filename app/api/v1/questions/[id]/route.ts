import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { questionOut } from "@/lib/api/v1/content";
import { deleteQuestion, QuestionPatchInput, updateQuestion } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

const TAGS = { tags: { include: { tag: { select: { id: true, name: true } } } } } as const;

/** GET /api/v1/questions/{id} */
export const GET = apiRoute<{ id: string }>({ scope: "assessments:read" }, async (ctx) => {
  const question = await prisma.question.findFirst({ where: { id: ctx.params.id, tenantId: ctx.tenantId }, include: TAGS });
  if (!question) throw new DomainError(404, "not_found", "Question not found.");
  return { data: questionOut(question) };
});

/** PATCH /api/v1/questions/{id} */
export const PATCH = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  const question = await updateQuestion(apiKeyActor(ctx), ctx.params.id, ctx.json(QuestionPatchInput));
  if (!question) throw new DomainError(404, "not_found", "Question not found.");
  return { data: questionOut(question) };
});

/** DELETE /api/v1/questions/{id} — also removes it from every quiz. */
export const DELETE = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  await deleteQuestion(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
