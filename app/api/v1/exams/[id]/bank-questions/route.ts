import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { BankQuestionQuery } from "@/lib/api/v1/admin-schemas";
import { findExam } from "@/lib/exams/admin";

/**
 * GET /api/v1/exams/{id}/bank-questions — the question picker: one bank's
 * questions, filtered, with the section of this exam each is already in.
 */
export const GET = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const query = ctx.query(BankQuestionQuery);
  await findExam(ctx.tenantId, ctx.params.id);
  const bank = await prisma.questionBank.findFirst({ where: { id: query.bank_id, tenantId: ctx.tenantId }, select: { id: true } });
  if (!bank) throw new DomainError(404, "not_found", "Question bank not found.");

  const q = query.q?.trim();
  const rows = await prisma.question.findMany({
    where: {
      tenantId: ctx.tenantId,
      bankId: bank.id,
      ...(q ? { prompt: { contains: q, mode: "insensitive" as const } } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.difficulty === "none" ? { difficulty: null } : query.difficulty ? { difficulty: query.difficulty } : {}),
      ...(query.tag_id ? { tags: { some: { tagId: query.tag_id } } } : {}),
    },
    orderBy: { createdAt: "asc" },
    take: 301,
    select: {
      id: true,
      type: true,
      prompt: true,
      points: true,
      difficulty: true,
      groupId: true,
      tags: { select: { tag: { select: { id: true, name: true } } } },
    },
  });
  const used = await prisma.examSectionItem.findMany({
    where: { section: { examId: ctx.params.id }, questionId: { in: rows.map((r) => r.id) } },
    select: { questionId: true, sectionId: true },
  });
  const usedIn = new Map(used.map((u) => [u.questionId, u.sectionId]));
  return {
    data: {
      truncated: rows.length > 300,
      questions: rows.slice(0, 300).map((r) => ({
        id: r.id,
        type: r.type,
        prompt: r.prompt,
        points: r.points,
        difficulty: r.difficulty,
        inPassage: !!r.groupId,
        tags: r.tags.map((t) => t.tag),
        usedInSectionId: usedIn.get(r.id) ?? null,
      })),
    },
  };
});
