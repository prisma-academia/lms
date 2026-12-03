import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { emitEvent } from "@/lib/integrations/events";
import { sanitizeHtml } from "@/lib/content/sanitize-html";
import { resolveLessonLibraryRef } from "@/lib/courses/lesson-library";
import { assertLessonContent, withLessonAnchors } from "@/lib/courses/lesson-content";
import { assertExamLessonContent } from "@/lib/exams/admin";
import { auditFields, type ServiceActor } from "./actor";

/**
 * Course, module (LessonGroup) and lesson writes, shared by the admin routes
 * (app/api/tenant/courses/**) and the Developer API / MCP (app/api/v1/**).
 * Every function takes the actor explicitly and re-checks tenant ownership of
 * each id it is handed.
 */

const SLUG = z.string().min(1).max(80).regex(/^[a-z0-9-]+$/, "Use lowercase letters, digits and hyphens.");
export const CONTENT_TYPES = ["TEXT", "HTML", "VIDEO_URL", "FILE", "QUIZ", "EXAM"] as const;

// ───────────────────────────── Courses ─────────────────────────────

export const CourseCreateInput = z.object({
  title: z.string().min(1).max(200),
  slug: SLUG,
  description: z.string().max(5000).optional(),
  priceCents: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).optional(),
  instructorId: z.string().optional(),
  visibility: z.enum(["PUBLIC", "PRIVATE"]).optional(),
  externalId: z.string().min(1).max(200).nullable().optional(),
});

export const CoursePatchInput = z.object({
  title: z.string().min(1).max(200).optional(),
  slug: SLUG.optional(),
  description: z.string().max(5000).nullable().optional(),
  priceCents: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).optional(),
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
  visibility: z.enum(["PUBLIC", "PRIVATE"]).optional(),
  thumbnailKey: z.string().max(300).nullable().optional(),
  instructorId: z.string().nullable().optional(),
  externalId: z.string().min(1).max(200).nullable().optional(),
});

export async function findCourse(tenantId: string, id: string) {
  const course = await prisma.course.findFirst({ where: { id, tenantId } });
  if (!course) throw new DomainError(404, "not_found", "Course not found.");
  return course;
}

export async function createCourse(actor: ServiceActor, input: z.infer<typeof CourseCreateInput>) {
  const body = CourseCreateInput.parse(input);
  const existing = await prisma.course.findUnique({
    where: { tenantId_slug: { tenantId: actor.tenantId, slug: body.slug } },
  });
  if (existing) throw new DomainError(409, "slug_taken", "Course slug already in use.");

  const course = await prisma.course.create({
    data: {
      tenantId: actor.tenantId,
      title: body.title,
      slug: body.slug,
      description: body.description ?? null,
      priceCents: body.priceCents ?? null,
      currency: body.currency ?? "NGN",
      instructorId: body.instructorId ?? actor.userId,
      ...(body.visibility ? { visibility: body.visibility } : {}),
      ...(body.externalId !== undefined ? { externalId: body.externalId } : {}),
    },
  });
  await audit({
    ...auditFields(actor),
    action: "course.create",
    targetType: "Course",
    targetId: course.id,
    after: { title: course.title, slug: course.slug },
  });
  await emitEvent(actor.tenantId, "course.created", { courseId: course.id, title: course.title, slug: course.slug });
  return course;
}

export async function updateCourse(actor: ServiceActor, id: string, input: z.infer<typeof CoursePatchInput>) {
  const body = CoursePatchInput.parse(input);
  const before = await findCourse(actor.tenantId, id);

  if (body.slug && body.slug !== before.slug) {
    const clash = await prisma.course.findUnique({
      where: { tenantId_slug: { tenantId: actor.tenantId, slug: body.slug } },
    });
    if (clash) throw new DomainError(409, "slug_taken", "Course slug already in use.");
  }

  const publishing = body.status === "PUBLISHED" && before.status !== "PUBLISHED";
  const course = await prisma.course.update({
    where: { id },
    data: { ...body, publishedAt: publishing ? new Date() : before.publishedAt },
  });
  await audit({
    ...auditFields(actor),
    action: "course.update",
    targetType: "Course",
    targetId: course.id,
    before: { status: before.status, title: before.title },
    after: { status: course.status, title: course.title },
  });
  await emitEvent(actor.tenantId, publishing ? "course.published" : "course.updated", {
    courseId: course.id,
    title: course.title,
    slug: course.slug,
    status: course.status,
  });
  return course;
}

export async function deleteCourse(actor: ServiceActor, id: string) {
  const course = await findCourse(actor.tenantId, id);
  await prisma.course.delete({ where: { id: course.id } });
  await audit({
    ...auditFields(actor),
    action: "course.delete",
    targetType: "Course",
    targetId: course.id,
    before: { title: course.title, slug: course.slug },
  });
}

export type ReadinessIssue = { severity: "error" | "warning"; lessonId?: string; message: string };

/**
 * Whether a course is fit to publish. Errors block an API/MCP publish unless
 * the caller forces it; warnings never block. The admin UI does not call this
 * (staff have always been able to publish whatever they like).
 */
export async function courseReadiness(tenantId: string, courseId: string) {
  const course = await findCourse(tenantId, courseId);
  const lessons = await prisma.lesson.findMany({
    where: { tenantId, courseId },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    include: { libraryItem: { select: { id: true, mediaKind: true, processingStatus: true, processingError: true } } },
  });
  const issues: ReadinessIssue[] = [];
  if (!course.description?.trim()) issues.push({ severity: "warning", message: "The course has no description." });
  if (!course.thumbnailKey) issues.push({ severity: "warning", message: "The course has no thumbnail." });
  if (lessons.length === 0) issues.push({ severity: "error", message: "The course has no lessons." });

  const quizIds: string[] = [];
  for (const l of lessons) {
    const c = (l.contentJson ?? {}) as Record<string, unknown>;
    const at = (message: string, severity: ReadinessIssue["severity"] = "error") =>
      issues.push({ severity, lessonId: l.id, message: `“${l.title}”: ${message}` });
    switch (l.contentType) {
      case "HTML": {
        const text = typeof c.html === "string" ? c.html.replace(/<[^>]*>/g, "").trim() : "";
        if (text.length < 40) at("the lesson body is empty or too short.");
        break;
      }
      case "TEXT":
        if (typeof c.body !== "string" || !c.body.trim()) at("the lesson body is empty.");
        break;
      case "VIDEO_URL":
        if (typeof c.url !== "string" || !c.url.trim()) at("no video link is set.");
        break;
      case "FILE":
        if (!l.libraryItem) at("no library item is attached.");
        else if (l.libraryItem.processingStatus === "FAILED")
          at(`its media failed to process (${l.libraryItem.processingError ?? "unknown error"}).`);
        else if (
          (l.libraryItem.mediaKind === "VIDEO" || l.libraryItem.mediaKind === "AUDIO") &&
          l.libraryItem.processingStatus !== "READY"
        )
          at(`its media is still ${l.libraryItem.processingStatus.toLowerCase()}.`, "warning");
        break;
      case "QUIZ":
        if (typeof c.quizId !== "string") at("no quiz is attached.");
        else quizIds.push(c.quizId);
        break;
      case "EXAM":
        if (typeof c.examId !== "string") at("no exam is attached.");
        break;
    }
  }
  if (quizIds.length) {
    const counts = await prisma.quizQuestion.groupBy({
      by: ["quizId"],
      where: { tenantId, quizId: { in: quizIds } },
      _count: { _all: true },
    });
    const have = new Map(counts.map((r) => [r.quizId, r._count._all]));
    for (const l of lessons) {
      const qid = (l.contentJson as Record<string, unknown> | null)?.quizId;
      if (l.contentType === "QUIZ" && typeof qid === "string" && !have.get(qid)) {
        issues.push({ severity: "error", lessonId: l.id, message: `“${l.title}”: the quiz has no questions.` });
      }
    }
  }
  return {
    courseId,
    ready: !issues.some((i) => i.severity === "error"),
    lessons: lessons.length,
    issues,
  };
}

// ───────────────────────────── Modules ─────────────────────────────

export const ModuleCreateInput = z.object({
  title: z.string().min(1).max(200),
  parentId: z.string().min(1).nullable().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

export const ModulePatchInput = z.object({
  title: z.string().min(1).max(200).optional(),
  sortOrder: z.number().int().min(0).optional(),
  parentId: z.string().min(1).nullable().optional(),
});

export function listModules(tenantId: string, courseId: string) {
  return prisma.lessonGroup.findMany({
    where: { courseId, tenantId },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
}

async function findModule(tenantId: string, courseId: string, id: string) {
  const group = await prisma.lessonGroup.findFirst({ where: { id, courseId, tenantId } });
  if (!group) throw new DomainError(404, "not_found", "Module not found.");
  return group;
}

async function assertParent(tenantId: string, courseId: string, parentId: string | null | undefined, selfId?: string) {
  if (!parentId) return;
  if (parentId === selfId) throw new DomainError(400, "invalid_parent", "A group cannot be its own parent.");
  const parent = await prisma.lessonGroup.findFirst({ where: { id: parentId, courseId, tenantId } });
  if (!parent) throw new DomainError(400, "invalid_parent", "Parent group not found in this course.");
}

export async function createModule(actor: ServiceActor, courseId: string, input: z.infer<typeof ModuleCreateInput>) {
  const body = ModuleCreateInput.parse(input);
  await findCourse(actor.tenantId, courseId);
  await assertParent(actor.tenantId, courseId, body.parentId);
  const maxOrder = await prisma.lessonGroup.aggregate({
    where: { tenantId: actor.tenantId, courseId, parentId: body.parentId ?? null },
    _max: { sortOrder: true },
  });
  return prisma.lessonGroup.create({
    data: {
      tenantId: actor.tenantId,
      courseId,
      parentId: body.parentId ?? null,
      title: body.title,
      sortOrder: body.sortOrder ?? (maxOrder._max.sortOrder ?? -1) + 1,
    },
  });
}

export async function updateModule(actor: ServiceActor, courseId: string, id: string, input: z.infer<typeof ModulePatchInput>) {
  const body = ModulePatchInput.parse(input);
  await findModule(actor.tenantId, courseId, id);
  await assertParent(actor.tenantId, courseId, body.parentId, id);
  return prisma.lessonGroup.update({ where: { id }, data: body });
}

/** Lessons in the module are detached (groupId → null), not deleted. */
export async function deleteModule(actor: ServiceActor, courseId: string, id: string) {
  await findModule(actor.tenantId, courseId, id);
  await prisma.lessonGroup.delete({ where: { id } });
}

/** Set the order of modules (and optionally of lessons) in one go. Ids not listed keep their order. */
export const ReorderInput = z.object({
  modules: z.array(z.string().min(1)).max(500).optional(),
  lessons: z.array(z.string().min(1)).max(2000).optional(),
});

export async function reorderCourse(actor: ServiceActor, courseId: string, input: z.infer<typeof ReorderInput>) {
  const body = ReorderInput.parse(input);
  await findCourse(actor.tenantId, courseId);
  await prisma.$transaction(async (tx) => {
    if (body.modules?.length) {
      const found = await tx.lessonGroup.count({ where: { tenantId: actor.tenantId, courseId, id: { in: body.modules } } });
      if (found !== new Set(body.modules).size) throw new DomainError(400, "invalid_module", "Some module ids are not in this course.");
      for (const [i, id] of body.modules.entries()) await tx.lessonGroup.update({ where: { id }, data: { sortOrder: i } });
    }
    if (body.lessons?.length) {
      const found = await tx.lesson.count({ where: { tenantId: actor.tenantId, courseId, id: { in: body.lessons } } });
      if (found !== new Set(body.lessons).size) throw new DomainError(400, "invalid_lesson", "Some lesson ids are not in this course.");
      for (const [i, id] of body.lessons.entries()) await tx.lesson.update({ where: { id }, data: { sortOrder: i } });
    }
  });
}

// ───────────────────────────── Lessons ─────────────────────────────

export const LessonCreateInput = z.object({
  title: z.string().min(1).max(200),
  sortOrder: z.number().int().min(0).optional(),
  contentType: z.enum(CONTENT_TYPES).optional(),
  contentJson: z.record(z.string(), z.unknown()).optional(),
  assetKey: z.string().max(300).nullable().optional(),
  libraryItemId: z.string().min(1).nullable().optional(),
  durationMin: z.number().int().min(0).nullable().optional(),
  requireDwell: z.boolean().optional(),
  groupId: z.string().min(1).nullable().optional(),
});

export const LessonPatchInput = LessonCreateInput.partial();

export type LessonWriteOptions = {
  /**
   * Sanitize HTML before storing it. Always on for API/MCP writes; the admin
   * editor keeps its historical behaviour (sanitized at render only).
   */
  sanitize?: boolean;
};

const STYLE_BLOCK = /<style\b[^>]*>[\s\S]*?<\/style\s*>/gi;

/**
 * Sanitize lesson HTML for storage while keeping `<style>` blocks, which the
 * render path (`renderLessonHtml`) sanitizes and scopes itself. Dropping them
 * here would silently unstyle an agent-authored lesson.
 */
export function sanitizeLessonHtmlForStorage(html: string): string {
  const styles: string[] = [];
  const rest = html.replace(STYLE_BLOCK, (m) => {
    // A </style> inside the CSS would end the block early; refuse it.
    styles.push(m.replace(/<\/?(?!style\b)[a-z][^>]*>/gi, ""));
    return "";
  });
  return styles.join("\n") + sanitizeHtml(rest);
}

function prepareContent(contentType: string, contentJson: Record<string, unknown>, opts: LessonWriteOptions) {
  let json = contentJson;
  if (opts.sanitize && contentType === "HTML" && typeof json.html === "string") {
    json = { ...json, html: sanitizeLessonHtmlForStorage(json.html) };
  }
  return withLessonAnchors(contentType, json);
}

async function assertGroup(tenantId: string, courseId: string, groupId: string | null | undefined) {
  if (!groupId) return;
  const group = await prisma.lessonGroup.findFirst({ where: { id: groupId, courseId, tenantId } });
  if (!group) throw new DomainError(400, "invalid_group", "Module (lesson group) not found in this course.");
}

export async function findLesson(tenantId: string, courseId: string, id: string) {
  const lesson = await prisma.lesson.findFirst({ where: { id, courseId, tenantId } });
  if (!lesson) throw new DomainError(404, "not_found", "Lesson not found.");
  return lesson;
}

export async function createLesson(
  actor: ServiceActor,
  courseId: string,
  input: z.infer<typeof LessonCreateInput>,
  opts: LessonWriteOptions = {}
) {
  const body = LessonCreateInput.parse(input);
  await findCourse(actor.tenantId, courseId);
  await assertGroup(actor.tenantId, courseId, body.groupId);

  const contentType = body.contentType ?? "TEXT";
  assertLessonContent(contentType, body.contentJson);
  await assertExamLessonContent(actor.tenantId, contentType, body.contentJson);
  const ref = await resolveLessonLibraryRef({
    tenantId: actor.tenantId,
    contentType,
    libraryItemId: body.libraryItemId,
    assetKey: body.assetKey,
  });
  const maxOrder = await prisma.lesson.aggregate({
    where: { tenantId: actor.tenantId, courseId },
    _max: { sortOrder: true },
  });
  return prisma.lesson.create({
    data: {
      courseId,
      tenantId: actor.tenantId,
      title: body.title,
      sortOrder: body.sortOrder ?? (maxOrder._max.sortOrder ?? -1) + 1,
      contentType,
      contentJson: prepareContent(contentType, body.contentJson ?? {}, opts) as object,
      assetKey: ref.assetKey,
      libraryItemId: ref.libraryItemId,
      durationMin: body.durationMin ?? null,
      requireDwell: body.requireDwell ?? true,
      groupId: body.groupId ?? null,
    },
  });
}

export async function updateLesson(
  actor: ServiceActor,
  courseId: string,
  lessonId: string,
  input: z.infer<typeof LessonPatchInput>,
  opts: LessonWriteOptions = {}
) {
  const body = LessonPatchInput.parse(input);
  const lesson = await findLesson(actor.tenantId, courseId, lessonId);
  await assertGroup(actor.tenantId, courseId, body.groupId);

  const contentType = body.contentType ?? lesson.contentType;
  assertLessonContent(contentType, body.contentJson);
  // Switching a lesson to EXAM, or changing which exam it opens.
  if (contentType === "EXAM" && (body.contentType !== undefined || body.contentJson !== undefined)) {
    await assertExamLessonContent(
      actor.tenantId,
      contentType,
      body.contentJson ?? (lesson.contentJson as Record<string, unknown> | null) ?? undefined
    );
  }
  const needsRef = body.libraryItemId !== undefined || body.assetKey !== undefined || body.contentType !== undefined;
  const ref = needsRef
    ? await resolveLessonLibraryRef({
        tenantId: actor.tenantId,
        contentType,
        libraryItemId:
          body.libraryItemId !== undefined ? body.libraryItemId : contentType === "FILE" ? lesson.libraryItemId : null,
        assetKey: body.assetKey !== undefined ? body.assetKey : lesson.assetKey,
      })
    : null;

  return prisma.lesson.update({
    where: { id: lessonId },
    data: {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      ...(body.contentType !== undefined ? { contentType: body.contentType } : {}),
      ...(body.contentJson ? { contentJson: prepareContent(contentType, body.contentJson, opts) as object } : {}),
      ...(body.durationMin !== undefined ? { durationMin: body.durationMin } : {}),
      ...(body.requireDwell !== undefined ? { requireDwell: body.requireDwell } : {}),
      ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      ...(ref ? { libraryItemId: ref.libraryItemId, assetKey: ref.assetKey } : {}),
    },
  });
}

export async function deleteLesson(actor: ServiceActor, courseId: string, lessonId: string) {
  await findLesson(actor.tenantId, courseId, lessonId);
  await prisma.lesson.delete({ where: { id: lessonId } });
}
