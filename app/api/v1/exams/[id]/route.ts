import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import * as out from "@/lib/api/v1/serialize";
import { ExamPatch, examSettingsOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { deleteExam, updateExam } from "@/lib/exams/service";

/** GET /api/v1/exams/{id} — settings only; the paper and answer keys are never exposed. */
export const GET = apiRoute<{ id: string }>({ scope: "exams:read" }, async (ctx) => {
  const exam = await prisma.exam.findFirst({ where: { id: ctx.params.id, tenantId: ctx.tenantId } });
  if (!exam) throw new DomainError(404, "not_found", "Exam not found.");
  return { data: out.exam(exam) };
});

/** PATCH /api/v1/exams/{id} — settings can change at any time; the paper locks once sat. */
export const PATCH = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(ExamPatch);
  const exam = await updateExam(apiKeyActor(ctx), ctx.params.id, body);
  return { data: examSettingsOut(exam) };
});

/** DELETE /api/v1/exams/{id} — refused once anyone has sat it, or while a lesson uses it. */
export const DELETE = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  await deleteExam(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
