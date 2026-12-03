import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { bankOut } from "@/lib/api/v1/content";
import { BankPatchInput, deleteBank, findBank, updateBank } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/question-banks/{id} */
export const GET = apiRoute<{ id: string }>({ scope: "assessments:read" }, async (ctx) => {
  await findBank(ctx.tenantId, ctx.params.id);
  const bank = await prisma.questionBank.findFirstOrThrow({
    where: { id: ctx.params.id, tenantId: ctx.tenantId },
    include: { _count: { select: { questions: true } } },
  });
  return { data: bankOut(bank) };
});

/** PATCH /api/v1/question-banks/{id} */
export const PATCH = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  const bank = await updateBank(apiKeyActor(ctx), ctx.params.id, ctx.json(BankPatchInput));
  return { data: bankOut(bank) };
});

/** DELETE /api/v1/question-banks/{id} — deletes its questions too. */
export const DELETE = apiRoute<{ id: string }>({ scope: "assessments:write" }, async (ctx) => {
  await deleteBank(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
