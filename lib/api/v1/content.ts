import { z } from "zod";
import { ListQuery } from "./schemas";
import { generatedCourseSchema } from "@/lib/schemas/course-builder";
import { CoursePatchInput } from "@/lib/courses/service";

/**
 * Schemas and serializers for the authoring side of /api/v1: modules,
 * lessons, question banks, questions, quizzes and the media library. Kept
 * apart from ./schemas.ts (the integration side) so each stays readable.
 */

const iso = z.string().describe("ISO 8601 date-time");
const isoNullable = iso.nullable();
const json = z.unknown();

const d = (v: Date | null | undefined): string | null => (v ? v.toISOString() : null);
const dd = (v: Date): string => v.toISOString();
const num = (v: bigint | number | null | undefined): number | null => (v == null ? null : Number(v));

/* ───────────────────────────── modules & lessons ───────────────────────────── */

export const Module = z.object({
  id: z.string(),
  courseId: z.string(),
  title: z.string(),
  parentId: z.string().nullable(),
  sortOrder: z.number().int(),
  createdAt: iso,
});

export function moduleOut(g: { id: string; courseId: string; title: string; parentId: string | null; sortOrder: number; createdAt: Date }): z.infer<typeof Module> {
  return { id: g.id, courseId: g.courseId, title: g.title, parentId: g.parentId, sortOrder: g.sortOrder, createdAt: dd(g.createdAt) };
}

export const Lesson = z.object({
  id: z.string(),
  courseId: z.string(),
  moduleId: z.string().nullable(),
  title: z.string(),
  sortOrder: z.number().int(),
  contentType: z.enum(["TEXT", "HTML", "VIDEO_URL", "FILE", "QUIZ", "EXAM"]),
  content: z.record(z.string(), json).describe("HTML: {html}; VIDEO_URL: {url}; FILE: {allowDownload?}; QUIZ: {quizId}; EXAM: {examId}; TEXT: {body}."),
  libraryItemId: z.string().nullable(),
  durationMin: z.number().int().nullable(),
  requireDwell: z.boolean(),
  createdAt: iso,
});

export function lessonOut(l: {
  id: string;
  courseId: string;
  groupId: string | null;
  title: string;
  sortOrder: number;
  contentType: string;
  contentJson: unknown;
  libraryItemId: string | null;
  durationMin: number | null;
  requireDwell: boolean;
  createdAt: Date;
}): z.infer<typeof Lesson> {
  return {
    id: l.id,
    courseId: l.courseId,
    moduleId: l.groupId,
    title: l.title,
    sortOrder: l.sortOrder,
    contentType: l.contentType as z.infer<typeof Lesson>["contentType"],
    content: (l.contentJson && typeof l.contentJson === "object" ? l.contentJson : {}) as Record<string, unknown>,
    libraryItemId: l.libraryItemId,
    durationMin: l.durationMin,
    requireDwell: l.requireDwell,
    createdAt: dd(l.createdAt),
  };
}

/** Lesson input as the API speaks it: `moduleId`/`content` rather than `groupId`/`contentJson`. */
export const LessonWrite = z.object({
  title: z.string().min(1).max(200),
  moduleId: z.string().min(1).nullable().optional().describe("The module (section) the lesson belongs to."),
  contentType: z.enum(["HTML", "VIDEO_URL", "FILE", "QUIZ", "EXAM", "TEXT"]).default("HTML"),
  content: z
    .record(z.string(), json)
    .optional()
    .describe("HTML: {html} (sanitized on save; use the lesson block classes from the authoring guide). VIDEO_URL: {url} (YouTube, Vimeo or a direct .mp4). FILE: {allowDownload?} with libraryItemId. QUIZ: {quizId}. EXAM: {examId}."),
  libraryItemId: z.string().min(1).nullable().optional().describe("For FILE lessons: a library item (video, audio, PDF…)."),
  durationMin: z.number().int().min(0).nullable().optional(),
  requireDwell: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});
export const LessonPatch = LessonWrite.partial().extend({ contentType: LessonWrite.shape.contentType.unwrap().optional() });

export function lessonServiceInput(body: z.infer<typeof LessonPatch>) {
  return {
    ...(body.title !== undefined ? { title: body.title } : {}),
    ...(body.moduleId !== undefined ? { groupId: body.moduleId } : {}),
    ...(body.contentType !== undefined ? { contentType: body.contentType } : {}),
    ...(body.content !== undefined ? { contentJson: body.content } : {}),
    ...(body.libraryItemId !== undefined ? { libraryItemId: body.libraryItemId } : {}),
    ...(body.durationMin !== undefined ? { durationMin: body.durationMin } : {}),
    ...(body.requireDwell !== undefined ? { requireDwell: body.requireDwell } : {}),
    ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
  };
}

export const CourseFull = z.object({
  course: z.record(z.string(), json),
  modules: z.array(Module),
  lessons: z.array(Lesson),
});

export const Readiness = z.object({
  courseId: z.string(),
  ready: z.boolean(),
  lessons: z.number().int(),
  issues: z.array(z.object({ severity: z.enum(["error", "warning"]), lessonId: z.string().optional(), message: z.string() })),
});

export const CourseApiPatch = CoursePatchInput.omit({ status: true });

export const PublishBody = z.object({
  force: z.boolean().default(false).describe("Publish even when readiness reports errors."),
});

export const ThumbnailUploadBody = z.object({
  contentType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  contentLength: z.number().int().positive().describe("Exact file size in bytes; the PUT must match it."),
});

export const CourseImportBody = z.object({
  course: generatedCourseSchema.describe(
    "Modules (`groups`) with their lessons. HTML lessons take `html`; QUIZ lessons a full `quiz`; VIDEO_URL lessons `videoUrl`; FILE lessons `libraryItemId`. Appended after any existing content."
  ),
  allowEssays: z.boolean().default(false).describe("Allow ESSAY questions (graded against their rubric)."),
});

export const Upload = z.object({
  url: z.string().describe("Presigned PUT URL, valid 5 minutes."),
  key: z.string().describe("Pass this back as thumbnailKey."),
  headers: z.record(z.string(), z.string()).describe("Headers the PUT must carry."),
});

/* ───────────────────────────── assessments ───────────────────────────── */

export const QuestionBank = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  questionCount: z.number().int().optional(),
  createdAt: iso,
  updatedAt: iso,
});

export function bankOut(b: { id: string; name: string; description: string | null; createdAt: Date; updatedAt: Date; _count?: { questions: number } }): z.infer<typeof QuestionBank> {
  return {
    id: b.id,
    name: b.name,
    description: b.description,
    ...(b._count ? { questionCount: b._count.questions } : {}),
    createdAt: dd(b.createdAt),
    updatedAt: dd(b.updatedAt),
  };
}

export const Question = z.object({
  id: z.string(),
  bankId: z.string(),
  type: z.string(),
  prompt: z.string(),
  options: json,
  answer: json,
  rubric: json,
  points: z.number(),
  hint: z.string().nullable(),
  explanation: z.string().nullable(),
  difficulty: z.string().nullable(),
  media: json,
  source: z.object({ lessonId: z.string(), anchor: z.string().nullable(), excerpt: z.string().nullable() }).nullable(),
  tags: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  createdAt: iso,
});

export function questionOut(q: {
  id: string;
  bankId: string;
  type: string;
  prompt: string;
  optionsJson: unknown;
  answerJson: unknown;
  rubricJson: unknown;
  points: number;
  hint: string | null;
  explanation: string | null;
  difficulty: string | null;
  mediaJson: unknown;
  sourceLessonId: string | null;
  sourceAnchor: string | null;
  sourceExcerpt: string | null;
  createdAt: Date;
  tags?: Array<{ tag: { id: string; name: string } }>;
}): z.infer<typeof Question> {
  return {
    id: q.id,
    bankId: q.bankId,
    type: q.type,
    prompt: q.prompt,
    options: q.optionsJson ?? null,
    answer: q.answerJson ?? null,
    rubric: q.rubricJson ?? null,
    points: q.points,
    hint: q.hint,
    explanation: q.explanation,
    difficulty: q.difficulty,
    media: q.mediaJson ?? null,
    source: q.sourceLessonId ? { lessonId: q.sourceLessonId, anchor: q.sourceAnchor, excerpt: q.sourceExcerpt } : null,
    ...(q.tags ? { tags: q.tags.map((t) => t.tag) } : {}),
    createdAt: dd(q.createdAt),
  };
}

export const Quiz = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  passingScore: z.number().int().nullable(),
  timeLimitMin: z.number().int().nullable(),
  hintsEnabled: z.boolean(),
  showReviewLinks: z.boolean(),
  questionCount: z.number().int().optional(),
  questions: z.array(z.object({ questionId: z.string(), sortOrder: z.number().int(), points: z.number().int().nullable(), question: Question.optional() })).optional(),
  createdAt: iso,
  updatedAt: iso,
});

type QuestionRow = Parameters<typeof questionOut>[0];

export function quizOut(q: {
  id: string;
  title: string;
  description: string | null;
  passingScore: number | null;
  timeLimitMin: number | null;
  hintsEnabled: boolean;
  showReviewLinks: boolean;
  createdAt: Date;
  updatedAt: Date;
  _count?: { questions: number };
  questions?: Array<{ questionId: string; sortOrder: number; points: number | null; question?: QuestionRow }>;
}): z.infer<typeof Quiz> {
  return {
    id: q.id,
    title: q.title,
    description: q.description,
    passingScore: q.passingScore,
    timeLimitMin: q.timeLimitMin,
    hintsEnabled: q.hintsEnabled,
    showReviewLinks: q.showReviewLinks,
    ...(q._count ? { questionCount: q._count.questions } : {}),
    ...(q.questions
      ? {
          questions: q.questions.map((qq) => ({
            questionId: qq.questionId,
            sortOrder: qq.sortOrder,
            points: qq.points,
            ...(qq.question ? { question: questionOut(qq.question) } : {}),
          })),
        }
      : {}),
    createdAt: dd(q.createdAt),
    updatedAt: dd(q.updatedAt),
  };
}

/* ───────────────────────────── library ───────────────────────────── */

export const LibraryFolder = z.object({ id: z.string(), name: z.string(), parentId: z.string().nullable(), itemCount: z.number().int().optional() });

export const LibraryItem = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  contentType: z.string(),
  mediaKind: z.string(),
  sizeBytes: z.number().nullable(),
  folderId: z.string().nullable(),
  durationSeconds: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  processingStatus: z.enum(["NONE", "QUEUED", "PROCESSING", "READY", "FAILED"]).describe("Video/audio must be READY before learners can stream it."),
  processingProgress: z.number().int().nullable(),
  processingError: z.string().nullable(),
  hasPoster: z.boolean(),
  renditions: z.array(z.string()).describe("HLS rendition names, e.g. 720p."),
  trackCount: z.number().int().optional(),
  createdAt: iso,
  updatedAt: iso,
  processedAt: isoNullable,
});

export function libraryItemOut(i: {
  id: string;
  name: string;
  title: string | null;
  description: string | null;
  contentType: string;
  mediaKind: string;
  sizeBytes: bigint | number;
  folderId: string | null;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  processingStatus: "NONE" | "QUEUED" | "PROCESSING" | "READY" | "FAILED";
  processingProgress: number | null;
  processingError: string | null;
  posterKey: string | null;
  renditionsJson: unknown;
  createdAt: Date;
  updatedAt: Date;
  processedAt: Date | null;
  _count?: { tracks: number };
}): z.infer<typeof LibraryItem> {
  const renditions = Array.isArray(i.renditionsJson)
    ? (i.renditionsJson as Array<{ name?: unknown }>).map((r) => String(r?.name ?? "")).filter(Boolean)
    : [];
  return {
    id: i.id,
    name: i.name,
    title: i.title,
    description: i.description,
    contentType: i.contentType,
    mediaKind: i.mediaKind,
    sizeBytes: num(i.sizeBytes),
    folderId: i.folderId,
    durationSeconds: i.durationSeconds,
    width: i.width,
    height: i.height,
    processingStatus: i.processingStatus,
    processingProgress: i.processingProgress,
    processingError: i.processingError,
    hasPoster: Boolean(i.posterKey),
    renditions,
    ...(i._count ? { trackCount: i._count.tracks } : {}),
    createdAt: dd(i.createdAt),
    updatedAt: dd(i.updatedAt),
    processedAt: d(i.processedAt),
  };
}

export const LibraryItemListQuery = ListQuery.extend({
  folder_id: z.string().min(1).max(64).optional(),
  media_kind: z.enum(["VIDEO", "AUDIO", "PDF", "IMAGE", "DOC", "ARCHIVE", "OTHER"]).optional(),
  processing_status: z.enum(["NONE", "QUEUED", "PROCESSING", "READY", "FAILED"]).optional(),
  q: z.string().min(1).max(200).optional().describe("Search name and title."),
});

export const UploadSession = z.object({
  id: z.string(),
  partSizeBytes: z.number().int(),
  totalParts: z.number().int(),
  expiresAt: iso,
  parts: z.array(z.object({ partNumber: z.number().int(), url: z.string() })).describe("Presigned PUT URLs (valid 1 hour). PUT each byte range [ (n-1)*partSizeBytes, n*partSizeBytes ) of the file to part n's URL. ETags need not be reported."),
  instructions: z.string(),
});

export function uploadSessionOut(
  s: { id: string; partSizeBytes: number; totalParts: number; expiresAt: Date },
  parts: Array<{ partNumber: number; url: string }>
): z.infer<typeof UploadSession> {
  return {
    id: s.id,
    partSizeBytes: s.partSizeBytes,
    totalParts: s.totalParts,
    expiresAt: dd(s.expiresAt),
    parts,
    instructions:
      s.totalParts === 1
        ? "PUT the whole file to parts[0].url (e.g. curl -X PUT --upload-file file.mp4 '<url>'), then POST /library/uploads/{id}/complete."
        : `Split the file into ${s.totalParts} chunks of ${s.partSizeBytes} bytes (the last one shorter) and PUT chunk n to the URL of part n. ` +
          "Request more URLs with POST /library/uploads/{id}/parts if needed, then POST /library/uploads/{id}/complete. ETags need not be reported.",
  };
}

export const PresignPartsBody = z.object({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).min(1).max(100),
});

export const Track =z.object({ id: z.string(), kind: z.string(), lang: z.string(), label: z.string(), isDefault: z.boolean(), createdAt: iso });

export function trackOut(t: { id: string; kind: string; lang: string; label: string; isDefault: boolean; createdAt: Date }): z.infer<typeof Track> {
  return { id: t.id, kind: t.kind, lang: t.lang, label: t.label, isDefault: t.isDefault, createdAt: dd(t.createdAt) };
}

export const Deleted = z.object({ id: z.string(), deleted: z.boolean() });
