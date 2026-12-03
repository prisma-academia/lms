import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { ListQuery } from "@/lib/api/v1/schemas";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { questionOut } from "@/lib/api/v1/content";
import { createQuestion, findBank, QuestionCreateInput } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

const TAGS = { tags: { include: { tag: { select: { id: true, name: true } } } } } as const;

/** GET /api/v1/question-banks/{id}/questions — includes answer keys. */
export const GET = apiRoute<{ id: string }>({ scope: "assessments:read" }, async (ctx) => {
  const q = ctx.query(ListQuery);
  await findBank(ctx.tenantId, ctx.params.id);
  const rows = await prisma.question.findMany({
    where: { tenantId: ctx.tenantId, bankId: ctx.params.id, ...sinceFilter(q, "createdAt") },
    include: TAGS,
    ...pageArgs(q, "createdAt"),
  });
  return page(rows, q, questionOut);
});

/** POST /api/v1/question-banks/{id}/questions — see GET /question-types for option/answer shapes. */
export const POST = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  const { question, duplicates } = await createQuestion(apiKeyActor(ctx), ctx.params.id, ctx.json(QuestionCreateInput));
  return { data: { ...questionOut(question), duplicates }, status: 201 };
});
