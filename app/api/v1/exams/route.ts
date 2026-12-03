import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { ExamListQuery } from "@/lib/api/v1/schemas";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import * as out from "@/lib/api/v1/serialize";
import { ExamCreate, examSettingsOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { createExam } from "@/lib/exams/service";

/** GET /api/v1/exams */
export const GET = apiRoute({ scope: "exams:read" }, async (ctx) => {
  const q = ctx.query(ExamListQuery);
  const rows = await prisma.exam.findMany({
    where: { tenantId: ctx.tenantId, ...sinceFilter(q, "updatedAt"), ...(q.status ? { status: q.status } : {}) },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, out.exam);
});

/** POST /api/v1/exams — a DRAFT exam with one empty section ("Section A"). */
export const POST = apiRoute({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(ExamCreate);
  const exam = await createExam(apiKeyActor(ctx), body);
  return { data: examSettingsOut(exam), status: 201 };
});
