import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { Prisma } from "@/lib/generated/prisma/client";
import { questionColumns, questionWriteSchema } from "@/lib/assessments/question-io";
import { questionSourceInput, resolveQuestionSource } from "@/lib/assessments/question-source";
import { parseRubric } from "@/lib/schemas/essay-grading";
import { isManualQuestion } from "@/lib/schemas/question";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";

/**
 * Question banks, questions and quizzes: the writes shared by the admin routes
 * (app/api/tenant/question-banks|questions|quizzes) and the Developer API/MCP.
 */

const TAGS_INCLUDE = { tags: { include: { tag: { select: { id: true, name: true } } } } } as const;

// ───────────────────────────── Banks ─────────────────────────────

export const BankCreateInput = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
});
export const BankPatchInput = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
});

export async function findBank(tenantId: string, id: string) {
  const bank = await prisma.questionBank.findFirst({ where: { id, tenantId } });
  if (!bank) throw new DomainError(404, "not_found", "Question bank not found.");
  return bank;
}

export async function createBank(actor: ServiceActor, input: z.infer<typeof BankCreateInput>) {
  const body = BankCreateInput.parse(input);
  const bank = await prisma.questionBank.create({
    data: { tenantId: actor.tenantId, name: body.name, description: body.description ?? null },
  });
  await audit({ ...auditFields(actor), action: "question_bank.create", targetType: "QuestionBank", targetId: bank.id, after: { name: bank.name } });
  return bank;
}

export async function updateBank(actor: ServiceActor, id: string, input: z.infer<typeof BankPatchInput>) {
  const body = BankPatchInput.parse(input);
  await findBank(actor.tenantId, id);
  const bank = await prisma.questionBank.update({ where: { id }, data: body });
  await audit({ ...auditFields(actor), action: "question_bank.update", targetType: "QuestionBank", targetId: bank.id, after: { name: bank.name } });
  return bank;
}

export async function deleteBank(actor: ServiceActor, id: string) {
  const bank = await findBank(actor.tenantId, id);
  await prisma.questionBank.delete({ where: { id } });
  await audit({ ...auditFields(actor), action: "question_bank.delete", targetType: "QuestionBank", targetId: id, before: { name: bank.name } });
}

// ───────────────────────────── Questions ─────────────────────────────

export const QuestionCreateInput = questionWriteSchema.extend({
  /** Where the answer is taught (a reading lesson, optionally a heading id in it). */
  source: questionSourceInput.optional(),
});
export const QuestionPatchInput = questionWriteSchema.partial().extend({
  /** Where the answer is taught; null clears it. */
  source: questionSourceInput.optional(),
});

async function assertTags(tagIds: string[] | undefined) {
  if (!tagIds || tagIds.length === 0) return;
  const found = await prisma.questionTag.findMany({ where: { id: { in: tagIds } }, select: { id: true } });
  if (found.length !== new Set(tagIds).size) {
    throw new DomainError(400, "invalid_tags", "One or more tags do not belong to this tenant.");
  }
}

async function assertQuestionGroup(bankId: string, groupId: string | null | undefined) {
  if (!groupId) return;
  const group = await prisma.questionGroup.findFirst({ where: { id: groupId, bankId }, select: { id: true } });
  if (!group) throw new DomainError(400, "invalid_group", "That passage is not in this bank.");
}

export async function createQuestion(actor: ServiceActor, bankId: string, input: z.infer<typeof QuestionCreateInput>) {
  const body = QuestionCreateInput.parse(input);
  await findBank(actor.tenantId, bankId);
  await assertTags(body.tagIds);
  await assertQuestionGroup(bankId, body.groupId);

  const columns = questionColumns({
    type: body.type,
    prompt: body.prompt,
    options: body.options,
    answer: body.answer,
    rubric: body.rubric,
  });
  const source = body.source !== undefined ? await resolveQuestionSource(actor.tenantId, body.source) : null;

  const question = await prisma.question.create({
    data: {
      tenantId: actor.tenantId,
      bankId,
      ...columns,
      ...(source ?? {}),
      rubricJson: columns.rubricJson ?? Prisma.DbNull,
      points: body.points ?? 1,
      hint: body.hint?.trim() || null,
      difficulty: body.difficulty ?? null,
      explanation: body.explanation?.trim() || null,
      negativePoints: body.negativePoints ?? null,
      partialCredit: body.partialCredit ?? false,
      mediaJson: body.media ? (body.media as object) : Prisma.DbNull,
      groupId: body.groupId ?? null,
      tags: body.tagIds
        ? { create: [...new Set(body.tagIds)].map((tagId) => ({ tenantId: actor.tenantId, tagId })) }
        : undefined,
    },
    include: TAGS_INCLUDE,
  });

  // A near-identical question already in the bank is worth flagging, not refusing.
  const duplicates = await prisma.question.count({
    where: { bankId, promptHash: columns.promptHash, id: { not: question.id } },
  });
  return { question, duplicates };
}

export async function findQuestion(tenantId: string, id: string) {
  const question = await prisma.question.findFirst({ where: { id, tenantId } });
  if (!question) throw new DomainError(404, "not_found", "Question not found.");
  return question;
}

export async function updateQuestion(actor: ServiceActor, id: string, input: z.infer<typeof QuestionPatchInput>) {
  const body = QuestionPatchInput.parse(input);
  const question = await findQuestion(actor.tenantId, id);

  // The whole question is re-checked against its EFFECTIVE values whenever any
  // part of what is graded changes, since a PATCH may change the type, the
  // options, the key or the prompt (blanks live in the prompt) on its own.
  const nextType = body.type ?? question.type;
  const touchesKey =
    body.type !== undefined || body.prompt !== undefined || body.options !== undefined ||
    body.answer !== undefined || body.rubric !== undefined;
  const columns = touchesKey
    ? questionColumns({
        type: nextType,
        prompt: body.prompt ?? question.prompt,
        options: body.options !== undefined ? body.options : question.optionsJson,
        answer: body.answer !== undefined ? body.answer : question.answerJson,
        rubric:
          nextType === "ESSAY"
            ? body.rubric !== undefined
              ? body.rubric
              : parseRubric(question.rubricJson)
            : body.rubric ?? null,
      })
    : null;
  await assertQuestionGroup(question.bankId, body.groupId);
  await assertTags(body.tagIds);

  // Validated before the write: a source naming another academy's lesson, or
  // a heading that is not in the lesson, is rejected here.
  const source = body.source !== undefined ? await resolveQuestionSource(actor.tenantId, body.source) : null;

  await prisma.$transaction([
    prisma.question.update({
      where: { id },
      data: {
        ...(body.hint !== undefined ? { hint: body.hint?.trim() || null } : {}),
        ...(source ?? {}),
        ...(columns
          ? {
              type: columns.type,
              prompt: columns.prompt,
              optionsJson: columns.optionsJson,
              answerJson: columns.answerJson,
              promptHash: columns.promptHash,
              // Switching away from ESSAY clears the rubric, so a question can
              // never carry a stale rubric that the grader might later act on.
              rubricJson: columns.rubricJson ?? Prisma.DbNull,
            }
          : {}),
        ...(body.points !== undefined ? { points: body.points } : {}),
        ...(body.difficulty !== undefined ? { difficulty: body.difficulty } : {}),
        ...(body.explanation !== undefined ? { explanation: body.explanation?.trim() || null } : {}),
        ...(body.negativePoints !== undefined ? { negativePoints: body.negativePoints } : {}),
        ...(body.partialCredit !== undefined ? { partialCredit: body.partialCredit } : {}),
        ...(body.media !== undefined ? { mediaJson: body.media ? (body.media as object) : Prisma.DbNull } : {}),
        ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      },
    }),
    ...(body.tagIds !== undefined
      ? [
          prisma.questionTagLink.deleteMany({ where: { questionId: id } }),
          ...(body.tagIds.length > 0
            ? [
                prisma.questionTagLink.createMany({
                  data: [...new Set(body.tagIds)].map((tagId) => ({ tenantId: actor.tenantId, questionId: id, tagId })),
                }),
              ]
            : []),
        ]
      : []),
  ]);

  return prisma.question.findFirst({ where: { id }, include: TAGS_INCLUDE });
}

export async function deleteQuestion(actor: ServiceActor, id: string) {
  await findQuestion(actor.tenantId, id);
  await prisma.question.delete({ where: { id } });
}

// ───────────────────────────── Quizzes ─────────────────────────────

export const QuizCreateInput = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  passingScore: z.number().int().min(0).max(100).nullable().optional(),
  timeLimitMin: z.number().int().min(1).max(600).nullable().optional(),
  hintsEnabled: z.boolean().optional(),
  showReviewLinks: z.boolean().optional(),
});
export const QuizPatchInput = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  passingScore: z.number().int().min(0).max(100).nullable().optional(),
  timeLimitMin: z.number().int().min(1).max(600).nullable().optional(),
  hintsEnabled: z.boolean().optional(),
  showReviewLinks: z.boolean().optional(),
});
export const QuizQuestionsInput = z.object({
  questions: z
    .array(
      z.object({
        questionId: z.string().min(1),
        sortOrder: z.number().int().min(0).optional(),
        points: z.number().int().min(0).max(1000).nullable().optional(),
      })
    )
    .max(500),
});

export async function findQuiz(tenantId: string, id: string) {
  const quiz = await prisma.quiz.findFirst({ where: { id, tenantId } });
  if (!quiz) throw new DomainError(404, "not_found", "Quiz not found.");
  return quiz;
}

export async function getQuizWithQuestions(tenantId: string, id: string) {
  const quiz = await prisma.quiz.findFirst({
    where: { id, tenantId },
    include: { questions: { orderBy: { sortOrder: "asc" }, include: { question: { include: TAGS_INCLUDE } } } },
  });
  if (!quiz) throw new DomainError(404, "not_found", "Quiz not found.");
  return quiz;
}

export async function createQuiz(actor: ServiceActor, input: z.infer<typeof QuizCreateInput>) {
  const body = QuizCreateInput.parse(input);
  const quiz = await prisma.quiz.create({
    data: {
      tenantId: actor.tenantId,
      title: body.title,
      description: body.description ?? null,
      passingScore: body.passingScore ?? null,
      timeLimitMin: body.timeLimitMin ?? null,
      ...(body.hintsEnabled !== undefined ? { hintsEnabled: body.hintsEnabled } : {}),
      ...(body.showReviewLinks !== undefined ? { showReviewLinks: body.showReviewLinks } : {}),
    },
  });
  await audit({ ...auditFields(actor), action: "quiz.create", targetType: "Quiz", targetId: quiz.id, after: { title: quiz.title } });
  return quiz;
}

export async function updateQuiz(actor: ServiceActor, id: string, input: z.infer<typeof QuizPatchInput>) {
  const body = QuizPatchInput.parse(input);
  await findQuiz(actor.tenantId, id);
  return prisma.quiz.update({ where: { id }, data: body });
}

export async function deleteQuiz(actor: ServiceActor, id: string) {
  await findQuiz(actor.tenantId, id);
  await prisma.quiz.delete({ where: { id } });
}

/** Replace the full set of questions in a quiz. */
export async function setQuizQuestions(actor: ServiceActor, id: string, input: z.infer<typeof QuizQuestionsInput>) {
  const { questions } = QuizQuestionsInput.parse(input);
  await findQuiz(actor.tenantId, id);

  const byId = new Map(questions.map((q) => [q.questionId, q]));
  const items = [...byId.values()];
  if (items.length > 0) {
    const found = await prisma.question.findMany({
      where: { tenantId: actor.tenantId, id: { in: items.map((q) => q.questionId) } },
      select: { id: true, type: true },
    });
    if (found.length !== items.length) {
      throw new DomainError(400, "invalid_questions", "One or more questions do not belong to this tenant.");
    }
    // A quiz grades on submit and gates the next lesson, so it cannot wait
    // for a person to mark an upload, a recording or code. Exams can.
    if (found.some((q) => isManualQuestion(q.type))) {
      throw new DomainError(
        400,
        "manual_in_quiz",
        "File-upload, audio and code questions need a marker, so they can only be used in exams."
      );
    }
  }

  await prisma.$transaction([
    prisma.quizQuestion.deleteMany({ where: { quizId: id } }),
    ...(items.length > 0
      ? [
          prisma.quizQuestion.createMany({
            data: items.map((q, idx) => ({
              tenantId: actor.tenantId,
              quizId: id,
              questionId: q.questionId,
              sortOrder: q.sortOrder ?? idx,
              points: q.points ?? null,
            })),
          }),
        ]
      : []),
  ]);
  return { count: items.length };
}
