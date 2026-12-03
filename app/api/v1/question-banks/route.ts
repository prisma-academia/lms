import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { ListQuery } from "@/lib/api/v1/schemas";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { bankOut } from "@/lib/api/v1/content";
import { BankCreateInput, createBank } from "@/lib/assessments/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/question-banks */
export const GET = apiRoute({ scope: "assessments:read" }, async (ctx) => {
  const q = ctx.query(ListQuery);
  const rows = await prisma.questionBank.findMany({
    where: { tenantId: ctx.tenantId, ...sinceFilter(q, "updatedAt") },
    include: { _count: { select: { questions: true } } },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, bankOut);
});

/** POST /api/v1/question-banks */
export const POST = apiRoute({ scope: "assessments:write" }, async (ctx) => {
  const bank = await createBank(apiKeyActor(ctx), ctx.json(BankCreateInput));
  return { data: bankOut(bank), status: 201 };
});
