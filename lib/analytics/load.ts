import type { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import type * as A from "@/lib/api/v1/analytics-schemas";
import {
  PERIOD_PROBLEM_MESSAGES,
  buildCourseRows,
  buildLearnerRows,
  computeCourseDetail,
  computeLearnerDetail,
  computeOverview,
  latest,
  offsetPage,
  quizCourseMap,
  quizFactsFromGroups,
  quizIdOf,
  resolvePeriod,
  sortCourseRows,
  sortLearnerRows,
  stampEvents,
  type ActivityEvent,
  type EnrollmentFact,
  type LessonStamp,
  type PageMeta,
  type Period,
  type QuizAttemptRow,
  type QuizFact,
  type WatchSample,
} from "./metrics";

/**
 * Prisma loaders for /api/v1/analytics/**. Each endpoint reads the academy's
 * rows (or one group's) in a fixed handful of grouped / narrow queries — never
 * one query per learner or course — and hands them to the pure functions in
 * ./metrics.ts, which compute, sort and slice in memory.
 *
 * Computed on read. Past tens of thousands of learners per academy the next
 * step is a rollup table (per enrolment: lessons opened / completed, last
 * activity, quiz pass state) refreshed by a job, which these loaders would then
 * read instead of LessonProgress and QuizAttempt.
 *
 * Every query runs inside the API key's tenant context (the client extension
 * scopes it) and also names tenantId explicitly.
 */

type Scope = { tenantId: string; groupId: string | null };

type PeriodQuery = { from?: string; to?: string; group_id?: string };

const inGroup = (groupId: string) => ({ groupMemberships: { some: { groupId } } });

/** `{ client: … }` for models with a learner relation, when a group narrows the scope. */
function viaClient(s: Scope) {
  return s.groupId ? { client: inGroup(s.groupId) } : {};
}

function rangeOf(p: Period) {
  return { gte: p.from, lte: p.to };
}

function periodOf(q: { from?: string; to?: string }, now: Date): Period {
  const r = resolvePeriod(q, now);
  if (!r.period) throw new DomainError(400, "validation_error", PERIOD_PROBLEM_MESSAGES[r.problem]);
  return r.period;
}

async function scopeFor(tenantId: string, groupId: string | undefined): Promise<Scope> {
  if (groupId) {
    const g = await prisma.clientGroup.findFirst({ where: { id: groupId, tenantId }, select: { id: true } });
    if (!g) throw new DomainError(404, "not_found", "Group not found.");
  }
  return { tenantId, groupId: groupId ?? null };
}

/* ───────────────────────────── shared loaders ───────────────────────────── */

/** Enrolments with their lesson-progress rows summed: two queries. */
async function loadEnrollmentFacts(s: Scope, narrow: { courseId?: string; clientId?: string } = {}): Promise<EnrollmentFact[]> {
  const enrollmentWhere = { ...viaClient(s), ...narrow };
  const hasFilter = Object.keys(enrollmentWhere).length > 0;
  const [rows, progress] = await Promise.all([
    prisma.enrollment.findMany({
      where: { tenantId: s.tenantId, ...enrollmentWhere },
      select: { id: true, courseId: true, clientId: true, enrolledAt: true, completedAt: true, progressPercent: true, client: { select: { status: true } } },
    }),
    prisma.lessonProgress.groupBy({
      by: ["enrollmentId"],
      where: { tenantId: s.tenantId, ...(hasFilter ? { enrollment: enrollmentWhere } : {}) },
      _count: { _all: true, completedAt: true },
      _max: { startedAt: true, completedAt: true, mediaUpdatedAt: true },
      _sum: { watchedSeconds: true },
    }),
  ]);
  const byEnrollment = new Map(progress.map((p) => [p.enrollmentId, p]));
  return rows.map((e) => {
    const p = byEnrollment.get(e.id);
    return {
      id: e.id,
      courseId: e.courseId,
      clientId: e.clientId,
      learnerStatus: e.client.status,
      enrolledAt: e.enrolledAt,
      completedAt: e.completedAt,
      progressPercent: e.progressPercent,
      lessonsOpened: p?._count._all ?? 0,
      lessonsCompleted: p?._count.completedAt ?? 0,
      lastLessonActivityAt: p ? latest(p._max.startedAt, p._max.completedAt, p._max.mediaUpdatedAt) : null,
      watchedSeconds: p?._sum.watchedSeconds ?? 0,
    };
  });
}

/** Submitted quiz attempts per (learner, quiz), all time: one grouped query. */
async function loadQuizFacts(s: Scope, narrow: { clientId?: string } = {}): Promise<QuizFact[]> {
  const groups = await prisma.quizAttempt.groupBy({
    by: ["clientId", "quizId", "passed"],
    where: { tenantId: s.tenantId, submittedAt: { not: null }, ...viaClient(s), ...narrow },
    _count: { _all: true, scorePercent: true },
    _sum: { scorePercent: true },
    _max: { submittedAt: true },
  });
  return quizFactsFromGroups(
    groups.map((g) => ({
      clientId: g.clientId,
      quizId: g.quizId,
      passed: g.passed,
      count: g._count._all,
      scored: g._count.scorePercent,
      scoreSum: g._sum.scorePercent ?? 0,
      lastSubmittedAt: g._max.submittedAt,
    }))
  );
}

/** quizId → courses, from QUIZ lessons (content `{ quizId }`). */
async function loadQuizCourses(tenantId: string, courseIds?: string[]) {
  const lessons = await prisma.lesson.findMany({
    where: { tenantId, contentType: "QUIZ", ...(courseIds ? { courseId: { in: courseIds } } : {}) },
    select: { courseId: true, contentJson: true },
  });
  return quizCourseMap(lessons);
}

/** Lesson-progress rows with a timestamp inside the period. */
async function loadLessonStamps(s: Scope, p: Period, narrow: { courseId?: string } = {}): Promise<LessonStamp[]> {
  const range = rangeOf(p);
  const enrollmentWhere = { ...viaClient(s), ...narrow };
  const rows = await prisma.lessonProgress.findMany({
    where: {
      tenantId: s.tenantId,
      OR: [{ startedAt: range }, { completedAt: range }, { mediaUpdatedAt: range }],
      ...(Object.keys(enrollmentWhere).length ? { enrollment: enrollmentWhere } : {}),
    },
    select: { startedAt: true, completedAt: true, mediaUpdatedAt: true, enrollment: { select: { clientId: true, courseId: true } } },
  });
  return rows.map((r) => ({
    clientId: r.enrollment.clientId,
    courseId: r.enrollment.courseId,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    mediaUpdatedAt: r.mediaUpdatedAt,
  }));
}

/** Quiz attempts submitted inside the period. */
async function loadQuizSubmits(s: Scope, p: Period): Promise<QuizAttemptRow[]> {
  const rows = await prisma.quizAttempt.findMany({
    where: { tenantId: s.tenantId, submittedAt: rangeOf(p), ...viaClient(s) },
    select: { clientId: true, quizId: true, submittedAt: true, scorePercent: true, passed: true },
  });
  return rows.flatMap((r) => (r.submittedAt ? [{ ...r, submittedAt: r.submittedAt }] : []));
}

type ExamSubmit = { clientId: string; submittedAt: Date; scorePercent: number | null; passed: boolean | null; graded: boolean };

/** Exam attempts by learners (candidates with an account): the candidate filter. */
function learnerCandidate(s: Scope) {
  return { clientId: { not: null }, ...(s.groupId ? { client: inGroup(s.groupId) } : {}) };
}

/**
 * The non-course activity signals inside the period: library videos,
 * assignment and exam submissions, sign-in sessions. Sessions are not
 * tenant-scoped by the client extension, so they are filtered by tenantId
 * here and to the scope's learners by the callers.
 */
async function loadOtherSignals(s: Scope, p: Period): Promise<{ events: ActivityEvent[]; exams: ExamSubmit[] }> {
  const range = rangeOf(p);
  const [library, submissions, exams, sessions] = await Promise.all([
    prisma.libraryProgress.findMany({ where: { tenantId: s.tenantId, updatedAt: range, ...viaClient(s) }, select: { clientId: true, updatedAt: true } }),
    prisma.submission.findMany({ where: { tenantId: s.tenantId, submittedAt: range, ...viaClient(s) }, select: { clientId: true, submittedAt: true } }),
    prisma.examAttempt.findMany({
      where: { tenantId: s.tenantId, submittedAt: range, candidate: learnerCandidate(s) },
      select: { submittedAt: true, scorePercent: true, passed: true, gradingStatus: true, candidate: { select: { clientId: true } } },
    }),
    prisma.session.findMany({ where: { tenantId: s.tenantId, userType: "CLIENT", issuedAt: range }, select: { userId: true, issuedAt: true } }),
  ]);
  const examRows: ExamSubmit[] = exams.flatMap((a) =>
    a.submittedAt && a.candidate.clientId
      ? [{ clientId: a.candidate.clientId, submittedAt: a.submittedAt, scorePercent: a.scorePercent, passed: a.passed, graded: a.gradingStatus === "GRADED" && a.scorePercent !== null }]
      : []
  );
  const events: ActivityEvent[] = [
    ...library.map((r) => ({ clientId: r.clientId, at: r.updatedAt })),
    ...submissions.map((r) => ({ clientId: r.clientId, at: r.submittedAt })),
    ...examRows.map((r) => ({ clientId: r.clientId, at: r.submittedAt })),
    ...sessions.map((r) => ({ clientId: r.userId, at: r.issuedAt })),
  ];
  return { events, exams: examRows };
}

/** Latest non-course activity per learner, all time: library, assignments, exams, sessions. */
async function loadOtherLastSeen(s: Scope): Promise<Map<string, Date>> {
  const [library, submissions, exams, candidates, sessions] = await Promise.all([
    prisma.libraryProgress.groupBy({ by: ["clientId"], where: { tenantId: s.tenantId, ...viaClient(s) }, _max: { updatedAt: true } }),
    prisma.submission.groupBy({ by: ["clientId"], where: { tenantId: s.tenantId, ...viaClient(s) }, _max: { submittedAt: true } }),
    prisma.examAttempt.groupBy({
      by: ["candidateId"],
      where: { tenantId: s.tenantId, submittedAt: { not: null }, candidate: learnerCandidate(s) },
      _max: { submittedAt: true },
    }),
    prisma.examCandidate.findMany({ where: { tenantId: s.tenantId, ...learnerCandidate(s) }, select: { id: true, clientId: true } }),
    prisma.session.groupBy({ by: ["userId"], where: { tenantId: s.tenantId, userType: "CLIENT" }, _max: { issuedAt: true } }),
  ]);
  const out = new Map<string, Date>();
  const bump = (clientId: string | null, at: Date | null) => {
    if (!clientId || !at) return;
    const prev = out.get(clientId);
    if (!prev || at.getTime() > prev.getTime()) out.set(clientId, at);
  };
  for (const r of library) bump(r.clientId, r._max.updatedAt);
  for (const r of submissions) bump(r.clientId, r._max.submittedAt);
  const clientOf = new Map(candidates.map((c) => [c.id, c.clientId]));
  for (const r of exams) bump(clientOf.get(r.candidateId) ?? null, r._max.submittedAt);
  for (const r of sessions) bump(r.userId, r._max.issuedAt);
  return out;
}

/* ───────────────────────────── endpoints ───────────────────────────── */

type ListResult<T> = { data: T[]; meta: PageMeta };

export async function loadOverview(tenantId: string, q: PeriodQuery, now: Date): Promise<z.infer<typeof A.AnalyticsOverview>> {
  const period = periodOf(q, now);
  const s = await scopeFor(tenantId, q.group_id);
  const [learners, enrollments, publishedCourses, stamps, quizAttempts, other, certificates] = await Promise.all([
    prisma.client.findMany({
      where: { tenantId, ...(s.groupId ? inGroup(s.groupId) : {}) },
      select: { id: true, status: true, managedExternally: true, createdAt: true },
    }),
    prisma.enrollment.findMany({
      where: { tenantId, ...viaClient(s) },
      select: { courseId: true, enrolledAt: true, completedAt: true, progressPercent: true },
    }),
    prisma.course.count({ where: { tenantId, status: "PUBLISHED" } }),
    loadLessonStamps(s, period),
    loadQuizSubmits(s, period),
    loadOtherSignals(s, period),
    prisma.certificateAward.findMany({ where: { tenantId, issuedAt: rangeOf(period), ...viaClient(s) }, select: { issuedAt: true } }),
  ]);
  return computeOverview({
    period,
    learners,
    enrollments,
    publishedCourses,
    quizAttempts,
    examAttempts: other.exams,
    certificatesIssuedAt: certificates.map((c) => c.issuedAt),
    activity: [
      ...stampEvents(stamps),
      ...quizAttempts.map((a) => ({ clientId: a.clientId, at: a.submittedAt })),
      ...other.events,
    ],
  });
}

export async function loadCourseList(
  tenantId: string,
  q: z.infer<typeof A.CourseAnalyticsListQuery>,
  now: Date
): Promise<ListResult<z.infer<typeof A.CourseAnalyticsRow>>> {
  const period = periodOf(q, now);
  const s = await scopeFor(tenantId, q.group_id);
  const [courses, enrollments, quizFacts, quizCourses, lessonStamps, quizSubmits] = await Promise.all([
    prisma.course.findMany({ where: { tenantId, ...(q.status ? { status: q.status } : {}) }, select: { id: true, title: true, status: true } }),
    loadEnrollmentFacts(s),
    loadQuizFacts(s),
    loadQuizCourses(tenantId),
    loadLessonStamps(s, period),
    loadQuizSubmits(s, period),
  ]);
  const rows = buildCourseRows({ courses, enrollments, quizFacts, quizCourses, lessonStamps, quizSubmits }, period);
  return offsetPage(sortCourseRows(rows, q.sort, q.order), q.cursor, q.limit);
}

export async function loadCourseDetail(
  tenantId: string,
  courseId: string,
  q: z.infer<typeof A.CourseAnalyticsQuery>,
  now: Date
): Promise<z.infer<typeof A.CourseAnalytics>> {
  const period = periodOf(q, now);
  const s = await scopeFor(tenantId, q.group_id);
  const course = await prisma.course.findFirst({ where: { id: courseId, tenantId }, select: { id: true, title: true, status: true } });
  if (!course) throw new DomainError(404, "not_found", "Course not found.");

  const enrolledInScope = { enrollments: { some: { courseId } }, ...(s.groupId ? inGroup(s.groupId) : {}) };
  const enrollmentWhere = { courseId, ...viaClient(s) };
  const [lessons, quizLessons, enrollments, counts, lessonStamps] = await Promise.all([
    prisma.lesson.findMany({
      where: { tenantId, courseId },
      select: {
        id: true,
        title: true,
        sortOrder: true,
        contentType: true,
        libraryItemId: true,
        group: { select: { title: true } },
        libraryItem: { select: { durationSeconds: true } },
      },
    }),
    // Content only for QUIZ lessons ({ quizId }); other lessons' content can be large.
    prisma.lesson.findMany({
      where: { tenantId, courseId, contentType: "QUIZ" },
      select: { id: true, sortOrder: true, contentJson: true },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    }),
    loadEnrollmentFacts(s, { courseId }),
    prisma.lessonProgress.groupBy({
      by: ["lessonId"],
      where: { tenantId, enrollment: enrollmentWhere },
      _count: { _all: true, completedAt: true },
    }),
    loadLessonStamps(s, period, { courseId }),
  ]);

  // Quizzes in lesson order (a quiz opened by two lessons is listed once).
  const quizIds = [...new Set(quizLessons.flatMap((l) => quizIdOf(l.contentJson) ?? []))];
  const videoLessonIds = lessons.filter((l) => l.contentType === "VIDEO_URL").map((l) => l.id);
  const fileLessons = lessons.filter((l) => l.contentType === "FILE" && l.libraryItemId && (l.libraryItem?.durationSeconds ?? 0) > 0);
  const itemIds = [...new Set(fileLessons.map((l) => l.libraryItemId as string))];

  const [quizzes, attempts, videoRows, libraryRows] = await Promise.all([
    prisma.quiz.findMany({ where: { tenantId, id: { in: quizIds } }, select: { id: true, title: true } }),
    prisma.quizAttempt.findMany({
      where: { tenantId, quizId: { in: quizIds }, submittedAt: { not: null }, client: enrolledInScope },
      select: { clientId: true, quizId: true, submittedAt: true, scorePercent: true, passed: true },
    }),
    prisma.lessonProgress.findMany({
      where: { tenantId, lessonId: { in: videoLessonIds }, mediaDurationSeconds: { gt: 0 }, enrollment: enrollmentWhere },
      select: { lessonId: true, watchedSeconds: true, mediaDurationSeconds: true },
    }),
    prisma.libraryProgress.findMany({
      where: { tenantId, itemId: { in: itemIds }, client: enrolledInScope },
      select: { itemId: true, watchedSeconds: true },
    }),
  ]);

  const watch = new Map<string, WatchSample[]>();
  const addSample = (lessonId: string, sample: WatchSample) => {
    const list = watch.get(lessonId);
    if (list) list.push(sample);
    else watch.set(lessonId, [sample]);
  };
  for (const r of videoRows) addSample(r.lessonId, { watchedSeconds: r.watchedSeconds, durationSeconds: r.mediaDurationSeconds ?? 0 });
  const libraryByItem = new Map<string, number[]>();
  for (const r of libraryRows) {
    const list = libraryByItem.get(r.itemId);
    if (list) list.push(r.watchedSeconds);
    else libraryByItem.set(r.itemId, [r.watchedSeconds]);
  }
  for (const l of fileLessons) {
    const durationSeconds = l.libraryItem?.durationSeconds ?? 0;
    for (const watchedSeconds of libraryByItem.get(l.libraryItemId as string) ?? []) addSample(l.id, { watchedSeconds, durationSeconds });
  }

  const titles = new Map(quizzes.map((q) => [q.id, q.title]));
  return computeCourseDetail({
    course,
    period,
    now,
    inactiveDays: q.inactive_days,
    lessons: lessons.map((l) => ({ id: l.id, title: l.title, sortOrder: l.sortOrder, contentType: l.contentType, module: l.group?.title ?? null })),
    lessonCounts: new Map(counts.map((c) => [c.lessonId, { started: c._count._all, completed: c._count.completedAt }])),
    watch,
    enrollments,
    quizzes: quizIds.flatMap((id) => (titles.has(id) ? [{ id, title: titles.get(id) as string }] : [])),
    quizAttempts: attempts.flatMap((a) => (a.submittedAt ? [{ ...a, submittedAt: a.submittedAt }] : [])),
    lessonStamps,
  });
}

export async function loadLearnerList(
  tenantId: string,
  q: z.infer<typeof A.LearnerAnalyticsListQuery>,
  now: Date
): Promise<ListResult<z.infer<typeof A.LearnerAnalyticsRow>>> {
  const period = periodOf(q, now);
  const s = await scopeFor(tenantId, q.group_id);
  if (q.course_id) {
    const c = await prisma.course.findFirst({ where: { id: q.course_id, tenantId }, select: { id: true } });
    if (!c) throw new DomainError(404, "not_found", "Course not found.");
  }
  const [learners, enrollments, courses, quizFacts, quizCourses, certificates, otherLastSeen, lessonStamps, quizSubmits, other] = await Promise.all([
    prisma.client.findMany({
      where: {
        tenantId,
        ...(s.groupId ? inGroup(s.groupId) : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.course_id ? { enrollments: { some: { courseId: q.course_id } } } : {}),
      },
      select: { id: true, externalId: true, firstName: true, lastName: true, email: true, status: true, managedExternally: true, createdAt: true, lastLoginAt: true },
    }),
    loadEnrollmentFacts(s),
    prisma.course.findMany({ where: { tenantId }, select: { id: true, status: true } }),
    loadQuizFacts(s),
    loadQuizCourses(tenantId),
    prisma.certificateAward.groupBy({ by: ["clientId", "courseId"], where: { tenantId, ...viaClient(s) }, _count: { _all: true } }),
    loadOtherLastSeen(s),
    loadLessonStamps(s, period),
    loadQuizSubmits(s, period),
    loadOtherSignals(s, period),
  ]);
  const rows = buildLearnerRows(
    {
      learners,
      enrollments,
      courseStatus: new Map(courses.map((c) => [c.id, c.status])),
      quizFacts,
      quizCourses,
      certificates: certificates.map((c) => ({ clientId: c.clientId, courseId: c.courseId, count: c._count._all })),
      otherLastSeen,
      periodEvents: [...stampEvents(lessonStamps), ...quizSubmits.map((a) => ({ clientId: a.clientId, at: a.submittedAt })), ...other.events],
      lessonStamps,
      courseId: q.course_id ?? null,
      atRiskOnly: q.at_risk === true,
    },
    period,
    now,
    q.inactive_days
  );
  return offsetPage(sortLearnerRows(rows, q.sort, q.order), q.cursor, q.limit);
}

export async function loadLearnerDetail(
  tenantId: string,
  learnerId: string,
  q: z.infer<typeof A.LearnerAnalyticsQuery>,
  now: Date
): Promise<z.infer<typeof A.LearnerAnalytics>> {
  const learner = await prisma.client.findFirst({
    where: { id: learnerId, tenantId },
    select: { id: true, externalId: true, firstName: true, lastName: true, email: true, status: true, managedExternally: true, createdAt: true, lastLoginAt: true },
  });
  if (!learner) throw new DomainError(404, "not_found", "Learner not found.");
  const s: Scope = { tenantId, groupId: null };
  const [enrollments, attempts, exams, submissions, certificates, library, session] = await Promise.all([
    loadEnrollmentFacts(s, { clientId: learnerId }),
    prisma.quizAttempt.findMany({
      where: { tenantId, clientId: learnerId, submittedAt: { not: null } },
      select: { clientId: true, quizId: true, submittedAt: true, scorePercent: true, passed: true },
    }),
    prisma.examAttempt.findMany({
      where: { tenantId, submittedAt: { not: null }, candidate: { clientId: learnerId } },
      select: { examId: true, submittedAt: true, scorePercent: true, passed: true, gradingStatus: true, exam: { select: { title: true } } },
    }),
    prisma.submission.findMany({
      where: { tenantId, clientId: learnerId },
      select: { submittedAt: true, grade: { select: { points: true, maxPoints: true } } },
    }),
    prisma.certificateAward.findMany({
      where: { tenantId, clientId: learnerId },
      select: { serial: true, courseId: true, issuedAt: true, certificate: { select: { name: true } } },
    }),
    prisma.libraryProgress.aggregate({ where: { tenantId, clientId: learnerId }, _sum: { watchedSeconds: true }, _max: { updatedAt: true } }),
    prisma.session.aggregate({ where: { tenantId, userType: "CLIENT", userId: learnerId }, _max: { issuedAt: true } }),
  ]);
  const courseIds = [...new Set(enrollments.map((e) => e.courseId))];
  const [courses, lessonTotals, quizCourses] = await Promise.all([
    prisma.course.findMany({ where: { tenantId, id: { in: courseIds } }, select: { id: true, title: true, status: true } }),
    prisma.lesson.groupBy({ by: ["courseId"], where: { tenantId, courseId: { in: courseIds } }, _count: { _all: true } }),
    loadQuizCourses(tenantId, courseIds),
  ]);
  const courseById = new Map(courses.map((c) => [c.id, c]));
  const totals = new Map(lessonTotals.map((t) => [t.courseId, t._count._all]));
  return computeLearnerDetail({
    learner,
    now,
    inactiveDays: q.inactive_days,
    courses: enrollments.flatMap((e) => {
      const course = courseById.get(e.courseId);
      return course ? [{ course, enrollment: e, lessonsTotal: totals.get(e.courseId) ?? 0 }] : [];
    }),
    quizAttempts: attempts.flatMap((a) => (a.submittedAt ? [{ ...a, submittedAt: a.submittedAt }] : [])),
    quizCourses,
    examAttempts: exams.flatMap((a) =>
      a.submittedAt
        ? [{ examId: a.examId, title: a.exam.title, submittedAt: a.submittedAt, scorePercent: a.scorePercent, passed: a.passed, graded: a.gradingStatus === "GRADED" && a.scorePercent !== null }]
        : []
    ),
    submissions: submissions.map((r) => ({
      submittedAt: r.submittedAt,
      gradePercent: r.grade && r.grade.maxPoints > 0 ? (r.grade.points / r.grade.maxPoints) * 100 : null,
    })),
    certificates: certificates.map((c) => ({ serial: c.serial, name: c.certificate.name, courseId: c.courseId, issuedAt: c.issuedAt })),
    libraryWatchedSeconds: library._sum.watchedSeconds ?? 0,
    otherActivity: [library._max.updatedAt, session._max.issuedAt],
  });
}
