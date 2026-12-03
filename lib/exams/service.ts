import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import type { Prisma } from "@/lib/generated/prisma/client";
import { emitEvent } from "@/lib/integrations/events";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";
import {
  assertCertificate,
  assertCidrs,
  assertCodeFree,
  assertCourse,
  assertPaperEditable,
  examCreateSchema,
  examPatchSchema,
  findExam,
  isUniqueViolation,
  poolsSchema,
  publishChecklist,
  sittingWriteSchema,
} from "@/lib/exams/admin";
import { securitySchema } from "@/lib/exams/settings";
import type { ChecklistItem } from "@/lib/exams/admin-dto";

/**
 * Exam-authoring writes, shared by the admin routes (app/api/tenant/exams/**)
 * and the Developer API / MCP (app/api/v1/exams/**). The request schemas and
 * ownership checks live in ./admin.ts; this file holds the writes themselves,
 * taking the actor explicitly.
 */

export const SectionCreateInput = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().max(5000).nullable().optional(),
});

export const SectionPatchInput = z.object({
  title: z.string().trim().min(1, "Give the section a title.").max(200).optional(),
  instructions: z.string().max(5000).nullable().optional(),
  timeLimitMin: z.number().int().min(1).max(1440).nullable().optional(),
  shuffle: z.boolean().optional(),
  poolsJson: poolsSchema.optional(),
});

export const SectionOrderInput = z.object({ ids: z.array(z.string().min(1)).min(1).max(100) });

export const SectionItemsInput = z.object({
  items: z
    .array(
      z.object({
        questionId: z.string().min(1),
        points: z.number().int().min(0).max(1000).nullable().optional(),
      })
    )
    .max(500),
});

export const ExamStatusInput = z.object({ status: z.enum(["DRAFT", "CLOSED", "ARCHIVED"]) });

/** Who may draw from a bank. Staff go through their bank permissions; an API key may use any bank of its academy. */
export type BankCheck = (bankIds: string[]) => Promise<void>;

async function tenantBanks(tenantId: string, bankIds: string[]) {
  const ids = [...new Set(bankIds)];
  if (!ids.length) return;
  const found = await prisma.questionBank.count({ where: { id: { in: ids }, tenantId } });
  if (found !== ids.length) throw new DomainError(400, "invalid_bank", "A pool draws from a question bank that is not in this academy.");
}

async function auditAs(
  actor: ServiceActor,
  action: string,
  target: { type: string; id: string },
  data: { before?: unknown; after?: unknown } = {}
) {
  // Through JSON once, so Dates become strings before they reach a Json column.
  const plain = (v: unknown) => (v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as unknown));
  await audit({
    ...auditFields(actor),
    action,
    targetType: target.type,
    targetId: target.id,
    before: plain(data.before),
    after: plain(data.after),
  });
}

/* ───────────────────────────── exams ───────────────────────────── */

export async function createExam(actor: ServiceActor, input: unknown) {
  const body = examCreateSchema.parse(input);
  const code = body.code ?? null;
  await assertCodeFree(actor.tenantId, code);
  if (body.kind === "COURSE" && !body.courseId) {
    throw new DomainError(400, "course_required", "Choose the course this exam belongs to.");
  }
  await assertCourse(actor.tenantId, body.courseId);

  let exam;
  try {
    exam = await prisma.exam.create({
      data: {
        tenantId: actor.tenantId,
        title: body.title,
        code,
        kind: body.kind,
        courseId: body.courseId ?? null,
        durationMin: body.durationMin ?? 60,
        // A course exam is for the course's learners unless staff narrow it.
        accessMode: body.kind === "COURSE" ? "ENROLLED" : "INVITED",
        securityJson: securitySchema.parse({}) as object,
        createdById: actor.userId,
        sections: { create: [{ tenantId: actor.tenantId, title: "Section A", sortOrder: 0 }] },
      },
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new DomainError(409, "code_taken", `The code ${code} is already in use. Choose another.`);
    throw e;
  }
  await auditAs(actor, "exam.create", { type: "Exam", id: exam.id }, {
    after: { title: exam.title, code: exam.code, kind: exam.kind, courseId: exam.courseId },
  });
  return exam;
}

/** Settings can change at any time; the paper has its own functions, which lock once sat. */
export async function updateExam(actor: ServiceActor, id: string, input: unknown) {
  const body = examPatchSchema.parse(input);
  const before = await findExam(actor.tenantId, id);

  if (body.code !== undefined) await assertCodeFree(actor.tenantId, body.code, id);
  if (body.courseId !== undefined) await assertCourse(actor.tenantId, body.courseId);
  if (body.certificateId !== undefined) await assertCertificate(actor.tenantId, body.certificateId);

  const opensAt = body.opensAt !== undefined ? body.opensAt : before.opensAt;
  const closesAt = body.closesAt !== undefined ? body.closesAt : before.closesAt;
  if (opensAt && closesAt && closesAt <= opensAt) {
    throw new DomainError(400, "invalid_window", "The exam must close after it opens.");
  }
  const kind = body.kind ?? before.kind;
  const courseId = body.courseId !== undefined ? body.courseId : before.courseId;
  if (kind === "COURSE" && !courseId) {
    throw new DomainError(400, "course_required", "A course exam needs a course. Choose one, or make it a standalone exam.");
  }
  const accessMode = body.accessMode ?? before.accessMode;
  const accessCode = body.accessCode !== undefined ? body.accessCode : before.accessCode;
  if (accessMode === "ACCESS_CODE" && !accessCode) {
    throw new DomainError(400, "access_code_required", "Set the access code learners will type to join.");
  }

  const data: Prisma.ExamUncheckedUpdateInput = {};
  const { gradeBandsJson, toolsJson, securityJson, ...scalars } = body;
  Object.assign(data, scalars);
  if (gradeBandsJson !== undefined) data.gradeBandsJson = [...gradeBandsJson].sort((a, b) => b.min - a.min) as object[];
  if (toolsJson !== undefined) data.toolsJson = toolsJson as object;
  if (securityJson !== undefined) data.securityJson = securityJson as object;

  let exam;
  try {
    exam = await prisma.exam.update({ where: { id }, data });
  } catch (e) {
    if (isUniqueViolation(e)) throw new DomainError(409, "code_taken", "That code is already in use. Choose another.");
    throw e;
  }

  // The quit password lets an invigilator leave Safe Exam Browser; it has no
  // business in the activity log.
  const logged = securityJson
    ? { ...body, securityJson: { ...securityJson, seb: { ...securityJson.seb, quitPassword: securityJson.seb.quitPassword ? "(set)" : null } } }
    : body;
  await auditAs(actor, "exam.update", { type: "Exam", id }, {
    before: Object.fromEntries(Object.keys(body).map((k) => [k, k === "securityJson" ? "(previous policy)" : (before as Record<string, unknown>)[k]])),
    after: logged,
  });
  return exam;
}

export async function deleteExam(actor: ServiceActor, id: string) {
  const exam = await findExam(actor.tenantId, id);
  const attempts = await prisma.examAttempt.count({ where: { examId: id } });
  if (attempts > 0) {
    throw new DomainError(
      409,
      "has_attempts",
      `This exam has ${attempts} ${attempts === 1 ? "attempt" : "attempts"} and their results must be kept. Archive it instead: it disappears from candidates but the results stay.`
    );
  }
  const lessons = await prisma.lesson.count({
    where: { tenantId: actor.tenantId, contentType: "EXAM", contentJson: { path: ["examId"], equals: id } },
  });
  if (lessons > 0) {
    throw new DomainError(
      409,
      "in_lessons",
      `This exam is used by ${lessons} course ${lessons === 1 ? "lesson" : "lessons"}. Remove it from those lessons first, or archive it.`
    );
  }
  await prisma.exam.delete({ where: { id } });
  await auditAs(actor, "exam.delete", { type: "Exam", id }, { before: { title: exam.title, code: exam.code } });
}

export type PublishResult =
  | { ok: false; problems: string[]; checklist: ChecklistItem[] }
  | { ok: true; problems: []; checklist: ChecklistItem[]; exam: Awaited<ReturnType<typeof findExam>> };

/** Publish after the checklist passes. A blocked publish changes nothing and reports the problems. */
export async function publishExam(actor: ServiceActor, id: string): Promise<PublishResult> {
  const before = await findExam(actor.tenantId, id);
  const checklist = await publishChecklist(actor.tenantId, id);
  const problems = checklist.filter((c) => c.level === "error").map((c) => `${c.label}: ${c.detail}`);
  if (problems.length) return { ok: false, problems, checklist };

  const exam = await prisma.exam.update({ where: { id }, data: { status: "PUBLISHED", publishedAt: new Date() } });
  await emitEvent(actor.tenantId, "exam.published", {
    examId: exam.id,
    title: exam.title,
    code: exam.code,
    opensAt: exam.opensAt?.toISOString() ?? null,
    closesAt: exam.closesAt?.toISOString() ?? null,
  }).catch(() => undefined);
  await auditAs(actor, "exam.publish", { type: "Exam", id }, {
    before: { status: before.status },
    after: { status: exam.status, publishedAt: exam.publishedAt },
  });
  return { ok: true, problems: [], checklist, exam };
}

/** Unpublish (DRAFT), close or archive. Publishing has its own function (it runs the checklist). */
export async function setExamStatus(actor: ServiceActor, id: string, input: unknown) {
  const { status } = ExamStatusInput.parse(input);
  const before = await findExam(actor.tenantId, id);
  if (status === "DRAFT") {
    const attempts = await prisma.examAttempt.count({ where: { examId: id } });
    if (attempts > 0) {
      throw new DomainError(
        409,
        "has_attempts",
        "Candidates have already sat this exam, so it cannot go back to draft. Close it to stop new attempts, or archive it."
      );
    }
  }
  const exam = await prisma.exam.update({ where: { id }, data: { status } });
  await auditAs(actor, `exam.status.${status.toLowerCase()}`, { type: "Exam", id }, {
    before: { status: before.status },
    after: { status },
  });
  return exam;
}

/* ───────────────────────────── sections ───────────────────────────── */

async function findSection(examId: string, sectionId: string) {
  const section = await prisma.examSection.findFirst({ where: { id: sectionId, examId } });
  if (!section) throw new DomainError(404, "not_found", "Section not found.");
  return section;
}

export async function createExamSection(actor: ServiceActor, examId: string, input: unknown) {
  const body = SectionCreateInput.parse(input ?? {});
  await findExam(actor.tenantId, examId);
  await assertPaperEditable(examId);

  const existing = await prisma.examSection.findMany({ where: { examId }, select: { sortOrder: true } });
  const next = existing.reduce((m, s) => Math.max(m, s.sortOrder), -1) + 1;
  const letter = existing.length < 26 ? String.fromCharCode(65 + existing.length) : String(existing.length + 1);
  const section = await prisma.examSection.create({
    data: {
      tenantId: actor.tenantId,
      examId,
      title: body.title ?? `Section ${letter}`,
      instructions: body.instructions?.trim() || null,
      sortOrder: next,
    },
  });
  await auditAs(actor, "exam.section.create", { type: "ExamSection", id: section.id }, { after: { examId, title: section.title } });
  return section;
}

export async function updateExamSection(
  actor: ServiceActor,
  examId: string,
  sectionId: string,
  input: unknown,
  opts: { checkBanks?: BankCheck } = {}
) {
  const body = SectionPatchInput.parse(input);
  await findExam(actor.tenantId, examId);
  const before = await findSection(examId, sectionId);

  // Titles and instructions are wording; timing, shuffling and pools change the paper itself.
  if (body.timeLimitMin !== undefined || body.shuffle !== undefined || body.poolsJson !== undefined) {
    await assertPaperEditable(examId);
  }
  if (body.poolsJson) {
    const bankIds = body.poolsJson.map((r) => r.bankId);
    if (opts.checkBanks) await opts.checkBanks(bankIds);
    else await tenantBanks(actor.tenantId, bankIds);
  }

  const section = await prisma.examSection.update({
    where: { id: sectionId },
    data: {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.instructions !== undefined ? { instructions: body.instructions?.trim() || null } : {}),
      ...(body.timeLimitMin !== undefined ? { timeLimitMin: body.timeLimitMin } : {}),
      ...(body.shuffle !== undefined ? { shuffle: body.shuffle } : {}),
      ...(body.poolsJson !== undefined ? { poolsJson: body.poolsJson as object[] } : {}),
    },
  });
  await auditAs(actor, "exam.section.update", { type: "ExamSection", id: sectionId }, {
    before: { title: before.title, timeLimitMin: before.timeLimitMin, shuffle: before.shuffle, poolsJson: before.poolsJson },
    after: body,
  });
  return section;
}

export async function deleteExamSection(actor: ServiceActor, examId: string, sectionId: string) {
  await findExam(actor.tenantId, examId);
  const section = await findSection(examId, sectionId);
  await assertPaperEditable(examId);
  const count = await prisma.examSection.count({ where: { examId } });
  if (count <= 1) {
    throw new DomainError(409, "last_section", "An exam needs at least one section. Rename this one instead.");
  }
  await prisma.examSection.delete({ where: { id: sectionId } });
  await auditAs(actor, "exam.section.delete", { type: "ExamSection", id: sectionId }, { before: { examId, title: section.title } });
}

export async function reorderExamSections(actor: ServiceActor, examId: string, input: unknown) {
  const { ids } = SectionOrderInput.parse(input);
  await findExam(actor.tenantId, examId);
  await assertPaperEditable(examId);

  const sections = await prisma.examSection.findMany({ where: { examId }, select: { id: true } });
  const known = new Set(sections.map((s) => s.id));
  if (ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((s) => !known.has(s))) {
    throw new DomainError(400, "invalid_order", "The new order must list every section of this exam exactly once. Reload and try again.");
  }
  await prisma.$transaction(ids.map((sid, i) => prisma.examSection.update({ where: { id: sid }, data: { sortOrder: i } })));
  await auditAs(actor, "exam.section.reorder", { type: "Exam", id: examId }, { after: { ids } });
  return ids;
}

/* ───────────────────────────── section questions ───────────────────────────── */

type ItemIn = { questionId: string; points?: number | null };

/** Every question is this academy's, and none sits in another section of the same exam. */
async function assertItemsPlaceable(tenantId: string, examId: string, sectionId: string, items: ItemIn[]) {
  if (!items.length) return;
  const ids = items.map((i) => i.questionId);
  const found = await prisma.question.count({ where: { id: { in: ids }, tenantId } });
  if (found !== items.length) {
    throw new DomainError(400, "invalid_questions", "One or more questions are not in this academy's banks.");
  }
  // A question's id is its answer key on the paper, so it can appear once per exam.
  const elsewhere = await prisma.examSectionItem.findMany({
    where: { questionId: { in: ids }, section: { examId }, sectionId: { not: sectionId } },
    select: { section: { select: { title: true } } },
  });
  if (elsewhere.length) {
    throw new DomainError(
      409,
      "duplicate_question",
      `${elsewhere.length === 1 ? "A question is" : `${elsewhere.length} questions are`} already in "${elsewhere[0].section.title}". A question can appear only once in an exam.`
    );
  }
}

async function sectionForItems(actor: ServiceActor, examId: string, sectionId: string) {
  await findExam(actor.tenantId, examId);
  const section = await prisma.examSection.findFirst({ where: { id: sectionId, examId }, select: { id: true } });
  if (!section) throw new DomainError(404, "not_found", "Section not found.");
  await assertPaperEditable(examId);
}

/** Replace the hand-picked questions of one section, in the order given. Returns the count. */
export async function setExamSectionItems(actor: ServiceActor, examId: string, sectionId: string, input: unknown) {
  const { items: raw } = SectionItemsInput.parse(input);
  await sectionForItems(actor, examId, sectionId);
  const items = [...new Map(raw.map((it) => [it.questionId, it])).values()];
  await assertItemsPlaceable(actor.tenantId, examId, sectionId, items);

  await prisma.$transaction([
    prisma.examSectionItem.deleteMany({ where: { sectionId } }),
    ...(items.length
      ? [
          prisma.examSectionItem.createMany({
            data: items.map((it, i) => ({
              tenantId: actor.tenantId,
              sectionId,
              questionId: it.questionId,
              sortOrder: i,
              points: it.points ?? null,
            })),
          }),
        ]
      : []),
  ]);
  await auditAs(actor, "exam.section.items", { type: "ExamSection", id: sectionId }, {
    after: { examId, count: items.length, questionIds: items.map((i) => i.questionId) },
  });
  return items.length;
}

/** Append questions to a section (ones already in it keep their place, with the new points if given). */
export async function addExamSectionItems(actor: ServiceActor, examId: string, sectionId: string, input: unknown) {
  const { items: raw } = SectionItemsInput.parse(input);
  await sectionForItems(actor, examId, sectionId);
  const items = [...new Map(raw.map((it) => [it.questionId, it])).values()];
  await assertItemsPlaceable(actor.tenantId, examId, sectionId, items);

  const current = await prisma.examSectionItem.findMany({ where: { sectionId }, select: { id: true, questionId: true, sortOrder: true } });
  const have = new Map(current.map((c) => [c.questionId, c]));
  let next = current.reduce((m, c) => Math.max(m, c.sortOrder), -1) + 1;
  const ops = items.map((it) => {
    const row = have.get(it.questionId);
    if (row) {
      return it.points !== undefined
        ? prisma.examSectionItem.update({ where: { id: row.id }, data: { points: it.points } })
        : null;
    }
    return prisma.examSectionItem.create({
      data: { tenantId: actor.tenantId, sectionId, questionId: it.questionId, sortOrder: next++, points: it.points ?? null },
    });
  });
  const queued = ops.filter((o): o is NonNullable<typeof o> => o !== null);
  if (queued.length) await prisma.$transaction(queued);
  const added = items.filter((it) => !have.has(it.questionId)).length;
  await auditAs(actor, "exam.section.items_add", { type: "ExamSection", id: sectionId }, {
    after: { examId, added, questionIds: items.map((i) => i.questionId) },
  });
  return { added, count: current.length + added };
}

export async function removeExamSectionItem(actor: ServiceActor, examId: string, sectionId: string, questionId: string) {
  await sectionForItems(actor, examId, sectionId);
  const { count } = await prisma.examSectionItem.deleteMany({ where: { sectionId, questionId } });
  if (count > 0) {
    await auditAs(actor, "exam.section.items_remove", { type: "ExamSection", id: sectionId }, { before: { examId, questionId } });
  }
  return count > 0;
}

/* ───────────────────────────── sittings ───────────────────────────── */

export async function createExamSitting(actor: ServiceActor, examId: string, input: unknown) {
  const body = sittingWriteSchema.parse(input);
  await findExam(actor.tenantId, examId);
  const ipAllowlist = assertCidrs(body.ipAllowlist) ?? [];
  if (body.startsAt && body.endsAt && body.endsAt <= body.startsAt) {
    throw new DomainError(400, "invalid_window", "The sitting must end after it starts.");
  }
  const sitting = await prisma.examSitting.create({
    data: {
      tenantId: actor.tenantId,
      examId,
      name: body.name,
      startsAt: body.startsAt ?? null,
      endsAt: body.endsAt ?? null,
      venue: body.venue ?? null,
      capacity: body.capacity ?? null,
      ipAllowlist,
    },
  });
  await auditAs(actor, "exam.sitting.create", { type: "ExamSitting", id: sitting.id }, { after: { examId, ...body, ipAllowlist } });
  return sitting;
}

/* ───────────────────────────── course link ───────────────────────────── */

/**
 * Make the exam a course exam of `courseId`, or, with null, a standalone exam
 * again. A standalone exam for invited candidates with nobody invited yet
 * opens to the course's enrolees (what a new course exam gets); one with an
 * invite list keeps it. An exam open to enrolees goes back to invited
 * candidates when it leaves its course.
 */
export async function setExamCourse(actor: ServiceActor, id: string, courseId: string | null) {
  const before = await findExam(actor.tenantId, id);
  if (courseId) {
    const openToEnrolees =
      before.kind !== "COURSE" && before.accessMode === "INVITED" && (await prisma.examCandidate.count({ where: { examId: id } })) === 0;
    return updateExam(actor, id, { kind: "COURSE", courseId, ...(openToEnrolees ? { accessMode: "ENROLLED" } : {}) });
  }
  return updateExam(actor, id, { kind: "STANDALONE", courseId: null, ...(before.accessMode === "ENROLLED" ? { accessMode: "INVITED" } : {}) });
}
