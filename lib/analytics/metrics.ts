/**
 * Performance analytics behind /api/v1/analytics/**: learner, course and
 * cohort figures for one academy.
 *
 * Pure: no Prisma, no I/O and no clock (callers pass `now`), so every rule is
 * checked on synthetic data by `npm run verify:analytics`. The loaders in
 * ./load.ts turn database rows into these inputs.
 *
 * Conventions:
 *  - Rates are percentages 0–100 with one decimal, or null when the
 *    denominator is 0. Averages have one decimal, or are null with no data.
 *  - A period is inclusive at both ends. Snapshot figures (the state now) and
 *    period figures (inside from–to) are named apart: `…InPeriod`.
 *  - Weeks start on Monday, UTC. The first and last week of a series can be
 *    partial: only events inside the period count.
 *  - Learner activity: a lesson opened, completed or watched, a library video
 *    watched, a quiz / assignment / exam submitted, or a sign-in session.
 *    Course activity is narrower: lesson progress on the course and submitted
 *    attempts at the course's quizzes.
 *  - Quiz scores count graded attempts only (a score is set). Pass rates count
 *    attempts with a pass/fail decision.
 *  - Time spent: the platform does not track general time on page. The only
 *    time measure is video watch time (`watchedSeconds`).
 */
import { orderLessons } from "@/lib/courses/gating";

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
export const DEFAULT_PERIOD_DAYS = 30;
export const MAX_PERIOD_DAYS = 366;
export const DEFAULT_INACTIVE_DAYS = 14;
/** `not_started`: enrolled longer than this with no lesson opened. */
export const NOT_STARTED_AFTER_DAYS = 7;
/** `failing_quizzes`: this many failed attempts at one quiz, none passed. */
export const FAILED_QUIZ_ATTEMPTS = 2;

export const RISK_REASONS = ["inactive", "not_started", "failing_quizzes"] as const;
export type RiskReason = (typeof RISK_REASONS)[number];

export const PROGRESS_BUCKETS = ["0", "1-25", "26-50", "51-75", "76-99", "100"] as const;
export type ProgressBucket = (typeof PROGRESS_BUCKETS)[number];

export const COURSE_SORTS = ["enrollments", "completionRate", "avgProgress", "activeLearners", "title", "lastActivityAt"] as const;
export type CourseSort = (typeof COURSE_SORTS)[number];

export const LEARNER_SORTS = ["lastActiveAt", "avgProgress", "completedCourses", "enrollments", "avgQuizScore", "name"] as const;
export type LearnerSort = (typeof LEARNER_SORTS)[number];

export type SortOrder = "asc" | "desc";

/* ───────────────────────────── numbers ───────────────────────────── */

export function round1(n: number | null | undefined): number | null {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 10) / 10;
}

/** part / whole as a percentage with one decimal; null when whole is 0. */
export function rate(part: number, whole: number): number | null {
  if (!whole) return null;
  return round1((part / whole) * 100);
}

export function average(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return round1(s / xs.length);
}

export function averageOf(sum: number, count: number): number | null {
  return count > 0 ? round1(sum / count) : null;
}

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* ───────────────────────────── dates ───────────────────────────── */

export function latestOf(ds: Iterable<Date | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const d of ds) if (d && (!best || d.getTime() > best.getTime())) best = d;
  return best;
}

export function latest(...ds: Array<Date | null | undefined>): Date | null {
  return latestOf(ds);
}

export function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

/** YYYY-MM-DD (UTC). */
export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a: Date, b: Date): number {
  return (b.getTime() - a.getTime()) / DAY_MS;
}

/* ───────────────────────────── periods ───────────────────────────── */

export type Period = { from: Date; to: Date };
export type PeriodProblem = "invalid" | "order" | "too_long";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A date-only bound is the start (from) or the end (to) of that UTC day. */
export function parseBound(value: string, edge: "start" | "end"): Date {
  if (DATE_ONLY.test(value)) {
    const start = new Date(`${value}T00:00:00.000Z`);
    return edge === "end" ? new Date(start.getTime() + DAY_MS - 1) : start;
  }
  return new Date(value);
}

/**
 * `to` defaults to now and `from` to `to` minus 30 days. Refused when `from`
 * is after `to` or the period is longer than 366 days.
 */
export function resolvePeriod(
  input: { from?: string | null; to?: string | null },
  now: Date
): { period: Period; problem: null } | { period: null; problem: PeriodProblem } {
  const to = input.to ? parseBound(input.to, "end") : now;
  const from = input.from ? parseBound(input.from, "start") : new Date(to.getTime() - DEFAULT_PERIOD_DAYS * DAY_MS);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) return { period: null, problem: "invalid" };
  if (from.getTime() > to.getTime()) return { period: null, problem: "order" };
  if (to.getTime() - from.getTime() > MAX_PERIOD_DAYS * DAY_MS) return { period: null, problem: "too_long" };
  return { period: { from, to }, problem: null };
}

export const PERIOD_PROBLEM_MESSAGES: Record<PeriodProblem, string> = {
  invalid: "from / to must be ISO dates or date-times.",
  order: "from must be on or before to.",
  too_long: `The period can be at most ${MAX_PERIOD_DAYS} days.`,
};

/** Inclusive at both ends. */
export function inPeriod(d: Date | null | undefined, p: Period): boolean {
  return !!d && d.getTime() >= p.from.getTime() && d.getTime() <= p.to.getTime();
}

/* ───────────────────────────── weeks and activity ───────────────────────────── */

export function mondayUTC(d: Date): Date {
  const back = (d.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back));
}

/** Every Monday (UTC) from the week holding `from` to the week holding `to`. */
export function weekStarts(p: Period): Date[] {
  const out: Date[] = [];
  for (let w = mondayUTC(p.from).getTime(); w <= p.to.getTime(); w += WEEK_MS) out.push(new Date(w));
  return out;
}

export type ActivityEvent = { clientId: string; at: Date };

export type WeeklyPoint = { weekStart: string; enrollments: number; completions: number; activeLearners: number };

export function weeklySeries(
  p: Period,
  input: { enrolledAt: Iterable<Date>; completedAt: Iterable<Date | null>; activity: Iterable<ActivityEvent> }
): WeeklyPoint[] {
  const starts = weekStarts(p);
  if (starts.length === 0) return [];
  const first = starts[0].getTime();
  const points = starts.map((w) => ({ weekStart: isoDay(w), enrollments: 0, completions: 0, active: new Set<string>() }));
  const slot = (d: Date) => points[Math.round((mondayUTC(d).getTime() - first) / WEEK_MS)];
  for (const d of input.enrolledAt) if (inPeriod(d, p)) slot(d).enrollments++;
  for (const d of input.completedAt) if (d && inPeriod(d, p)) slot(d).completions++;
  for (const e of input.activity) if (inPeriod(e.at, p)) slot(e.at).active.add(e.clientId);
  return points.map(({ weekStart, enrollments, completions, active }) => ({ weekStart, enrollments, completions, activeLearners: active.size }));
}

/** Learners with at least one event in the period (optionally only those in `only`). */
export function activeLearnerIds(events: Iterable<ActivityEvent>, p: Period, only?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const e of events) if (inPeriod(e.at, p) && (!only || only.has(e.clientId))) out.add(e.clientId);
  return out;
}

/** A lesson-progress row's timestamps, with the enrolment's learner and course. */
export type LessonStamp = {
  clientId: string;
  courseId: string;
  startedAt: Date | null;
  completedAt: Date | null;
  mediaUpdatedAt: Date | null;
};

export function stampEvents(stamps: Iterable<LessonStamp>): Array<ActivityEvent & { courseId: string }> {
  const out: Array<ActivityEvent & { courseId: string }> = [];
  for (const s of stamps) {
    for (const at of [s.startedAt, s.completedAt, s.mediaUpdatedAt]) if (at) out.push({ clientId: s.clientId, courseId: s.courseId, at });
  }
  return out;
}

/* ───────────────────────────── progress ───────────────────────────── */

export function progressBucket(percent: number): ProgressBucket {
  const p = Math.round(percent);
  if (p <= 0) return "0";
  if (p <= 25) return "1-25";
  if (p <= 50) return "26-50";
  if (p <= 75) return "51-75";
  if (p <= 99) return "76-99";
  return "100";
}

export function progressDistribution(percents: Iterable<number>): Array<{ bucket: ProgressBucket; count: number }> {
  const counts = new Map<ProgressBucket, number>(PROGRESS_BUCKETS.map((b) => [b, 0]));
  for (const p of percents) {
    const b = progressBucket(p);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  return PROGRESS_BUCKETS.map((bucket) => ({ bucket, count: counts.get(bucket) ?? 0 }));
}

export function daysToComplete(enrolledAt: Date, completedAt: Date | null): number | null {
  if (!completedAt) return null;
  return round1(Math.max(0, daysBetween(enrolledAt, completedAt)));
}

export function medianDaysToComplete(rows: Iterable<{ enrolledAt: Date; completedAt: Date | null }>): number | null {
  const days: number[] = [];
  for (const r of rows) if (r.completedAt) days.push(Math.max(0, daysBetween(r.enrolledAt, r.completedAt)));
  return round1(median(days));
}

/* ───────────────────────────── quizzes ───────────────────────────── */

/** A submitted quiz attempt. */
export type QuizAttemptRow = {
  clientId: string;
  quizId: string;
  submittedAt: Date;
  scorePercent: number | null;
  passed: boolean | null;
};

/** One learner's submitted attempts at one quiz, summed. */
export type QuizFact = {
  clientId: string;
  quizId: string;
  submitted: number;
  passed: number;
  failed: number;
  /** Attempts with a score (graded). */
  scored: number;
  scoreSum: number;
  lastSubmittedAt: Date | null;
};

/** A `groupBy [clientId, quizId, passed]` row over submitted attempts. */
export type QuizGroupRow = {
  clientId: string;
  quizId: string;
  passed: boolean | null;
  count: number;
  scored: number;
  scoreSum: number;
  lastSubmittedAt: Date | null;
};

export function quizFactsFromGroups(rows: Iterable<QuizGroupRow>): QuizFact[] {
  const out = new Map<string, QuizFact>();
  for (const r of rows) {
    const key = `${r.clientId}\u0000${r.quizId}`;
    let f = out.get(key);
    if (!f) {
      f = { clientId: r.clientId, quizId: r.quizId, submitted: 0, passed: 0, failed: 0, scored: 0, scoreSum: 0, lastSubmittedAt: null };
      out.set(key, f);
    }
    f.submitted += r.count;
    if (r.passed === true) f.passed += r.count;
    if (r.passed === false) f.failed += r.count;
    f.scored += r.scored;
    f.scoreSum += r.scoreSum;
    f.lastSubmittedAt = latest(f.lastSubmittedAt, r.lastSubmittedAt);
  }
  return [...out.values()];
}

export function quizFactsFromAttempts(rows: Iterable<QuizAttemptRow>): QuizFact[] {
  const groups: QuizGroupRow[] = [];
  for (const a of rows) {
    groups.push({
      clientId: a.clientId,
      quizId: a.quizId,
      passed: a.passed,
      count: 1,
      scored: a.scorePercent === null ? 0 : 1,
      scoreSum: a.scorePercent ?? 0,
      lastSubmittedAt: a.submittedAt,
    });
  }
  return quizFactsFromGroups(groups);
}

export type QuizSummary = { attempts: number; avgScore: number | null; passRate: number | null };

export function summarizeQuizFacts(facts: Iterable<QuizFact>): QuizSummary {
  let attempts = 0;
  let scored = 0;
  let scoreSum = 0;
  let passed = 0;
  let decided = 0;
  for (const f of facts) {
    attempts += f.submitted;
    scored += f.scored;
    scoreSum += f.scoreSum;
    passed += f.passed;
    decided += f.passed + f.failed;
  }
  return { attempts, avgScore: averageOf(scoreSum, scored), passRate: rate(passed, decided) };
}

/**
 * Mean number of submitted attempts a learner needed to pass, counting the
 * passing one, over learners who passed. Rows may span learners and quizzes.
 */
export function avgAttemptsToPass(rows: Iterable<QuizAttemptRow>): number | null {
  const byPair = new Map<string, QuizAttemptRow[]>();
  for (const r of rows) {
    const key = `${r.clientId}\u0000${r.quizId}`;
    const list = byPair.get(key);
    if (list) list.push(r);
    else byPair.set(key, [r]);
  }
  const needed: number[] = [];
  for (const list of byPair.values()) {
    list.sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());
    const i = list.findIndex((a) => a.passed === true);
    if (i >= 0) needed.push(i + 1);
  }
  return average(needed);
}

export type QuizBreakdownRow = {
  quizId: string;
  title: string;
  attempts: number;
  learners: number;
  avgScore: number | null;
  passRate: number | null;
  avgAttemptsToPass: number | null;
};

export function quizBreakdown(quizzes: ReadonlyArray<{ id: string; title: string }>, rows: readonly QuizAttemptRow[]): QuizBreakdownRow[] {
  return quizzes.map((q) => {
    const mine = rows.filter((r) => r.quizId === q.id);
    const summary = summarizeQuizFacts(quizFactsFromAttempts(mine));
    return {
      quizId: q.id,
      title: q.title,
      attempts: summary.attempts,
      learners: new Set(mine.map((r) => r.clientId)).size,
      avgScore: summary.avgScore,
      passRate: summary.passRate,
      avgAttemptsToPass: avgAttemptsToPass(mine),
    };
  });
}

/** quizId → the courses whose QUIZ lessons open it. */
export type QuizCourseMap = ReadonlyMap<string, readonly string[]>;

/** A QUIZ lesson's content is `{ quizId }`. */
export function quizIdOf(contentJson: unknown): string | null {
  if (!contentJson || typeof contentJson !== "object") return null;
  const id = (contentJson as { quizId?: unknown }).quizId;
  return typeof id === "string" && id ? id : null;
}

export function quizCourseMap(quizLessons: Iterable<{ courseId: string; contentJson: unknown }>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const l of quizLessons) {
    const quizId = quizIdOf(l.contentJson);
    if (!quizId) continue;
    const list = out.get(quizId);
    if (!list) out.set(quizId, [l.courseId]);
    else if (!list.includes(l.courseId)) list.push(l.courseId);
  }
  return out;
}

export function quizzesOfCourse(facts: Iterable<QuizFact>, courseId: string, quizCourses: QuizCourseMap): QuizFact[] {
  const out: QuizFact[] = [];
  for (const f of facts) if (quizCourses.get(f.quizId)?.includes(courseId)) out.push(f);
  return out;
}

/* ───────────────────────────── enrolments and risk ───────────────────────────── */

/** An enrolment with its lesson-progress rows summed. */
export type EnrollmentFact = {
  id: string;
  courseId: string;
  clientId: string;
  learnerStatus: string;
  enrolledAt: Date;
  completedAt: Date | null;
  progressPercent: number;
  /** Lesson-progress rows: a row means the lesson was opened. */
  lessonsOpened: number;
  /** Rows with completedAt set. */
  lessonsCompleted: number;
  /** Latest startedAt / completedAt / mediaUpdatedAt over its rows. */
  lastLessonActivityAt: Date | null;
  /** VIDEO_URL lessons only; FILE videos keep watch time on LibraryProgress. */
  watchedSeconds: number;
};

/** Latest course activity on an enrolment: its lesson progress and the learner's attempts at the course's quizzes. */
export function courseActivityAt(e: Pick<EnrollmentFact, "lastLessonActivityAt">, courseQuizFacts: Iterable<QuizFact>): Date | null {
  let best = e.lastLessonActivityAt;
  for (const f of courseQuizFacts) best = latest(best, f.lastSubmittedAt);
  return best;
}

export type RiskInput = {
  learnerStatus: string;
  courseStatus: string;
  enrolledAt: Date;
  completedAt: Date | null;
  lessonsOpened: number;
  /** Latest course activity (see courseActivityAt). */
  lastActivityAt: Date | null;
  /** The learner's attempts at each of the course's quizzes. */
  quizzes: ReadonlyArray<{ passed: number; failed: number }>;
};

/**
 * Why one enrolment is at risk. Only an unfinished enrolment of an ACTIVE
 * learner on a PUBLISHED course can be: a suspended learner, a finished
 * enrolment, or a draft / archived course is never at risk.
 *  - inactive: no course activity for `inactiveDays`, counted from the later
 *    of enrolledAt and the last activity;
 *  - not_started: enrolled more than 7 days ago and no lesson opened;
 *  - failing_quizzes: 2+ failed attempts at one of the course's quizzes and
 *    no pass there.
 */
export function enrollmentRisk(e: RiskInput, now: Date, inactiveDays: number): RiskReason[] {
  if (e.learnerStatus !== "ACTIVE" || e.completedAt || e.courseStatus !== "PUBLISHED") return [];
  const reasons: RiskReason[] = [];
  const since = latest(e.enrolledAt, e.lastActivityAt) ?? e.enrolledAt;
  if (now.getTime() - since.getTime() >= inactiveDays * DAY_MS) reasons.push("inactive");
  if (e.lessonsOpened === 0 && now.getTime() - e.enrolledAt.getTime() > NOT_STARTED_AFTER_DAYS * DAY_MS) reasons.push("not_started");
  if (e.quizzes.some((q) => q.passed === 0 && q.failed >= FAILED_QUIZ_ATTEMPTS)) reasons.push("failing_quizzes");
  return reasons;
}

/** The learner's own quiz facts are filtered to the enrolment's course here. */
export function riskOfEnrollment(
  e: EnrollmentFact,
  courseStatus: string,
  learnerQuizFacts: Iterable<QuizFact>,
  quizCourses: QuizCourseMap,
  now: Date,
  inactiveDays: number
): RiskReason[] {
  const quizzes = quizzesOfCourse(learnerQuizFacts, e.courseId, quizCourses);
  return enrollmentRisk(
    {
      learnerStatus: e.learnerStatus,
      courseStatus,
      enrolledAt: e.enrolledAt,
      completedAt: e.completedAt,
      lessonsOpened: e.lessonsOpened,
      lastActivityAt: courseActivityAt(e, quizzes),
      quizzes,
    },
    now,
    inactiveDays
  );
}

/** At risk when any enrolment is; reasons de-duplicated, in a fixed order. */
export function combineRisk(lists: Iterable<readonly RiskReason[]>): { atRisk: boolean; riskReasons: RiskReason[] } {
  const seen = new Set<RiskReason>();
  for (const l of lists) for (const r of l) seen.add(r);
  const riskReasons = RISK_REASONS.filter((r) => seen.has(r));
  return { atRisk: riskReasons.length > 0, riskReasons };
}

/* ───────────────────────────── helpers ───────────────────────────── */

function groupInto<T>(rows: Iterable<T>, key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

const pairKey = (clientId: string, courseId: string) => `${clientId}\u0000${courseId}`;

/* ───────────────────────────── course rows ───────────────────────────── */

export type CourseRecord = { id: string; title: string; status: string };

export type CourseRow = {
  courseId: string;
  title: string;
  status: string;
  enrollments: number;
  newEnrollments: number;
  activeLearners: number;
  completions: number;
  completionsInPeriod: number;
  completionRate: number | null;
  avgProgress: number | null;
  medianDaysToComplete: number | null;
  avgQuizScore: number | null;
  quizPassRate: number | null;
  lastActivityAt: string | null;
};

export type CourseRowInput = {
  course: CourseRecord;
  /** This course's enrolments (in scope). */
  enrollments: readonly EnrollmentFact[];
  /** Attempts at the course's quizzes by its enrolled learners, all time. */
  quizFacts: readonly QuizFact[];
  /** Course activity events; only those inside the period are counted. */
  activity: readonly ActivityEvent[];
};

export function courseRow(input: CourseRowInput, p: Period): CourseRow {
  const { course, enrollments } = input;
  const completed = enrollments.filter((e) => e.completedAt);
  const quiz = summarizeQuizFacts(input.quizFacts);
  const last = latestOf([...enrollments.map((e) => e.lastLessonActivityAt), ...input.quizFacts.map((f) => f.lastSubmittedAt)]);
  return {
    courseId: course.id,
    title: course.title,
    status: course.status,
    enrollments: enrollments.length,
    newEnrollments: enrollments.filter((e) => inPeriod(e.enrolledAt, p)).length,
    activeLearners: activeLearnerIds(input.activity, p).size,
    completions: completed.length,
    completionsInPeriod: completed.filter((e) => inPeriod(e.completedAt, p)).length,
    completionRate: rate(completed.length, enrollments.length),
    avgProgress: average(enrollments.map((e) => e.progressPercent)),
    medianDaysToComplete: medianDaysToComplete(enrollments),
    avgQuizScore: quiz.avgScore,
    quizPassRate: quiz.passRate,
    lastActivityAt: isoOrNull(last),
  };
}

export type CourseRowsInput = {
  courses: readonly CourseRecord[];
  enrollments: readonly EnrollmentFact[];
  quizFacts: readonly QuizFact[];
  quizCourses: QuizCourseMap;
  /** Lesson-progress rows touched in the period. */
  lessonStamps: readonly LessonStamp[];
  /** Quiz attempts submitted in the period. */
  quizSubmits: ReadonlyArray<{ clientId: string; quizId: string; submittedAt: Date }>;
};

/** A quiz attempt counts for a course only when the learner is enrolled on it. */
export function buildCourseRows(input: CourseRowsInput, p: Period): CourseRow[] {
  const enrolls = groupInto(input.enrollments, (e) => e.courseId);
  const enrolled = new Set(input.enrollments.map((e) => pairKey(e.clientId, e.courseId)));
  const facts = new Map<string, QuizFact[]>();
  for (const f of input.quizFacts) {
    for (const c of input.quizCourses.get(f.quizId) ?? []) {
      if (!enrolled.has(pairKey(f.clientId, c))) continue;
      const list = facts.get(c);
      if (list) list.push(f);
      else facts.set(c, [f]);
    }
  }
  const events = new Map<string, ActivityEvent[]>();
  const push = (courseId: string, e: ActivityEvent) => {
    const list = events.get(courseId);
    if (list) list.push(e);
    else events.set(courseId, [e]);
  };
  for (const e of stampEvents(input.lessonStamps)) push(e.courseId, e);
  for (const s of input.quizSubmits) {
    for (const c of input.quizCourses.get(s.quizId) ?? []) {
      if (enrolled.has(pairKey(s.clientId, c))) push(c, { clientId: s.clientId, at: s.submittedAt });
    }
  }
  return input.courses.map((course) =>
    courseRow({ course, enrollments: enrolls.get(course.id) ?? [], quizFacts: facts.get(course.id) ?? [], activity: events.get(course.id) ?? [] }, p)
  );
}

/* ───────────────────────────── learner rows ───────────────────────────── */

export type LearnerRecord = {
  id: string;
  externalId: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string;
  status: string;
  managedExternally: boolean;
  createdAt: Date;
  lastLoginAt: Date | null;
};

export type LearnerRow = {
  learnerId: string;
  externalId: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string;
  status: string;
  enrollments: number;
  completedCourses: number;
  avgProgress: number | null;
  lessonsCompleted: number;
  lessonsCompletedInPeriod: number;
  avgQuizScore: number | null;
  quizPassRate: number | null;
  certificates: number;
  lastActiveAt: string | null;
  activeInPeriod: boolean;
  atRisk: boolean;
  riskReasons: RiskReason[];
};

export type LearnerRowsInput = {
  learners: readonly LearnerRecord[];
  /** Every enrolment of these learners (in scope), not only `courseId`'s. */
  enrollments: readonly EnrollmentFact[];
  courseStatus: ReadonlyMap<string, string>;
  quizFacts: readonly QuizFact[];
  quizCourses: QuizCourseMap;
  certificates: ReadonlyArray<{ clientId: string; courseId: string | null; count: number }>;
  /** Latest non-course activity per learner: library, assignments, exams, sessions. */
  otherLastSeen: ReadonlyMap<string, Date>;
  /** Every activity event around the period (filtered to it here). */
  periodEvents: readonly ActivityEvent[];
  /** Lesson-progress rows touched in the period. */
  lessonStamps: readonly LessonStamp[];
  /** Narrow the rows to one course: only its learners, and its figures. */
  courseId?: string | null;
  atRiskOnly?: boolean;
};

/** Latest activity of any kind, all time. */
export function learnerLastActive(input: {
  lastLoginAt: Date | null;
  other: Date | null | undefined;
  enrollments: Iterable<Pick<EnrollmentFact, "lastLessonActivityAt">>;
  quizFacts: Iterable<QuizFact>;
}): Date | null {
  let best = latest(input.lastLoginAt, input.other);
  for (const e of input.enrollments) best = latest(best, e.lastLessonActivityAt);
  for (const f of input.quizFacts) best = latest(best, f.lastSubmittedAt);
  return best;
}

/**
 * With `courseId`, a row describes the learner on that course: enrolment,
 * progress, quiz, certificate and risk figures cover that course only, while
 * lastActiveAt and activeInPeriod stay learner-wide.
 */
export function buildLearnerRows(input: LearnerRowsInput, p: Period, now: Date, inactiveDays: number): LearnerRow[] {
  const courseId = input.courseId ?? null;
  const enrolls = groupInto(input.enrollments, (e) => e.clientId);
  const quizzes = groupInto(input.quizFacts, (f) => f.clientId);
  const certs = new Map<string, number>();
  for (const c of input.certificates) {
    if (courseId && c.courseId !== courseId) continue;
    certs.set(c.clientId, (certs.get(c.clientId) ?? 0) + c.count);
  }
  const active = activeLearnerIds(input.periodEvents, p);
  const completedInPeriod = new Map<string, number>();
  for (const s of input.lessonStamps) {
    if (!s.completedAt || !inPeriod(s.completedAt, p) || (courseId && s.courseId !== courseId)) continue;
    completedInPeriod.set(s.clientId, (completedInPeriod.get(s.clientId) ?? 0) + 1);
  }

  const rows: LearnerRow[] = [];
  for (const learner of input.learners) {
    const all = enrolls.get(learner.id) ?? [];
    const mine = courseId ? all.filter((e) => e.courseId === courseId) : all;
    if (courseId && mine.length === 0) continue;
    const facts = quizzes.get(learner.id) ?? [];
    const myFacts = courseId ? quizzesOfCourse(facts, courseId, input.quizCourses) : facts;
    const risk = combineRisk(
      mine.map((e) => riskOfEnrollment({ ...e, learnerStatus: learner.status }, input.courseStatus.get(e.courseId) ?? "", facts, input.quizCourses, now, inactiveDays))
    );
    if (input.atRiskOnly && !risk.atRisk) continue;
    const quiz = summarizeQuizFacts(myFacts);
    let lessonsCompleted = 0;
    for (const e of mine) lessonsCompleted += e.lessonsCompleted;
    rows.push({
      learnerId: learner.id,
      externalId: learner.externalId,
      firstName: learner.firstName,
      lastName: learner.lastName,
      email: learner.email,
      status: learner.status,
      enrollments: mine.length,
      completedCourses: mine.filter((e) => e.completedAt).length,
      avgProgress: average(mine.map((e) => e.progressPercent)),
      lessonsCompleted,
      lessonsCompletedInPeriod: completedInPeriod.get(learner.id) ?? 0,
      avgQuizScore: quiz.avgScore,
      quizPassRate: quiz.passRate,
      certificates: certs.get(learner.id) ?? 0,
      lastActiveAt: isoOrNull(learnerLastActive({ lastLoginAt: learner.lastLoginAt, other: input.otherLastSeen.get(learner.id), enrollments: all, quizFacts: facts })),
      activeInPeriod: active.has(learner.id),
      atRisk: risk.atRisk,
      riskReasons: risk.riskReasons,
    });
  }
  return rows;
}

/* ───────────────────────────── sorting and paging ───────────────────────────── */

const textCollator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

/** Nulls sort last in either order; ties fall back to `id` ascending. */
export function sortRows<T>(rows: readonly T[], value: (r: T) => number | string | null, order: SortOrder, id: (r: T) => string): T[] {
  const dir = order === "asc" ? 1 : -1;
  return [...rows].sort((x, y) => {
    const a = value(x);
    const b = value(y);
    if (a !== null && b !== null && a !== b) {
      const c = typeof a === "number" && typeof b === "number" ? a - b : textCollator.compare(String(a), String(b));
      if (c !== 0) return c * dir;
    } else if (a === null && b !== null) return 1;
    else if (b === null && a !== null) return -1;
    const ix = id(x);
    const iy = id(y);
    return ix < iy ? -1 : ix > iy ? 1 : 0;
  });
}

const timeOf = (iso: string | null) => (iso ? Date.parse(iso) : null);

export function sortCourseRows(rows: readonly CourseRow[], sort: CourseSort, order: SortOrder): CourseRow[] {
  const value: Record<CourseSort, (r: CourseRow) => number | string | null> = {
    enrollments: (r) => r.enrollments,
    completionRate: (r) => r.completionRate,
    avgProgress: (r) => r.avgProgress,
    activeLearners: (r) => r.activeLearners,
    title: (r) => r.title,
    lastActivityAt: (r) => timeOf(r.lastActivityAt),
  };
  return sortRows(rows, value[sort], order, (r) => r.courseId);
}

export function learnerSortName(r: Pick<LearnerRow, "firstName" | "lastName" | "email">): string {
  return [r.lastName, r.firstName, r.email].filter((s) => s && s.trim()).join(" ").trim();
}

export function sortLearnerRows(rows: readonly LearnerRow[], sort: LearnerSort, order: SortOrder): LearnerRow[] {
  const value: Record<LearnerSort, (r: LearnerRow) => number | string | null> = {
    lastActiveAt: (r) => timeOf(r.lastActiveAt),
    avgProgress: (r) => r.avgProgress,
    completedCourses: (r) => r.completedCourses,
    enrollments: (r) => r.enrollments,
    avgQuizScore: (r) => r.avgQuizScore,
    name: (r) => learnerSortName(r),
  };
  return sortRows(rows, value[sort], order, (r) => r.learnerId);
}

export type PageMeta = { nextCursor: string | null; hasMore: boolean; limit: number };

/**
 * Offset paging for lists sorted by computed figures. The cursor is the
 * offset as a string; callers treat it as opaque.
 */
export function offsetPage<T>(rows: readonly T[], cursor: string | null | undefined, limit: number): { data: T[]; meta: PageMeta } {
  const parsed = cursor ? Number.parseInt(cursor, 10) : 0;
  const offset = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  const data = rows.slice(offset, offset + limit);
  const next = offset + data.length;
  const hasMore = next < rows.length;
  return { data, meta: { nextCursor: hasMore ? String(next) : null, hasMore, limit } };
}

/* ───────────────────────────── overview ───────────────────────────── */

export type AnalyticsOverview = {
  period: { from: string; to: string };
  learners: { total: number; active: number; suspended: number; managedExternally: number; newInPeriod: number; activeInPeriod: number };
  enrollments: { total: number; newInPeriod: number; completed: number; completedInPeriod: number; completionRate: number | null; avgProgress: number | null };
  courses: { published: number; withEnrollments: number };
  quizzes: { attemptsInPeriod: number; avgScore: number | null; passRate: number | null };
  exams: { gradedAttemptsInPeriod: number; avgScore: number | null; passRate: number | null };
  certificates: { issuedInPeriod: number };
  weekly: WeeklyPoint[];
};

export type OverviewInput = {
  period: Period;
  learners: ReadonlyArray<Pick<LearnerRecord, "id" | "status" | "managedExternally" | "createdAt">>;
  enrollments: ReadonlyArray<{ courseId: string; enrolledAt: Date; completedAt: Date | null; progressPercent: number }>;
  publishedCourses: number;
  /** Submitted quiz attempts (only those inside the period count). */
  quizAttempts: ReadonlyArray<{ submittedAt: Date; scorePercent: number | null; passed: boolean | null }>;
  /** Submitted exam attempts by the academy's learners; `graded` = final score set. */
  examAttempts: ReadonlyArray<{ submittedAt: Date; scorePercent: number | null; passed: boolean | null; graded: boolean }>;
  certificatesIssuedAt: readonly Date[];
  /** Every activity event; counted only for learners in `learners` and inside the period. */
  activity: readonly ActivityEvent[];
};

export function computeOverview(input: OverviewInput): AnalyticsOverview {
  const p = input.period;
  const ids = new Set(input.learners.map((l) => l.id));
  const activity = input.activity.filter((e) => ids.has(e.clientId));
  const completed = input.enrollments.filter((e) => e.completedAt);
  const quiz = input.quizAttempts.filter((a) => inPeriod(a.submittedAt, p));
  const quizScored = quiz.flatMap((a) => (a.scorePercent === null ? [] : [a.scorePercent]));
  const quizDecided = quiz.filter((a) => a.passed !== null);
  const exams = input.examAttempts.filter((a) => a.graded && a.scorePercent !== null && inPeriod(a.submittedAt, p));
  const examDecided = exams.filter((a) => a.passed !== null);
  return {
    period: { from: p.from.toISOString(), to: p.to.toISOString() },
    learners: {
      total: input.learners.length,
      active: input.learners.filter((l) => l.status === "ACTIVE").length,
      suspended: input.learners.filter((l) => l.status === "SUSPENDED").length,
      managedExternally: input.learners.filter((l) => l.managedExternally).length,
      newInPeriod: input.learners.filter((l) => inPeriod(l.createdAt, p)).length,
      activeInPeriod: activeLearnerIds(activity, p).size,
    },
    enrollments: {
      total: input.enrollments.length,
      newInPeriod: input.enrollments.filter((e) => inPeriod(e.enrolledAt, p)).length,
      completed: completed.length,
      completedInPeriod: completed.filter((e) => inPeriod(e.completedAt, p)).length,
      completionRate: rate(completed.length, input.enrollments.length),
      avgProgress: average(input.enrollments.map((e) => e.progressPercent)),
    },
    courses: {
      published: input.publishedCourses,
      withEnrollments: new Set(input.enrollments.map((e) => e.courseId)).size,
    },
    quizzes: {
      attemptsInPeriod: quiz.length,
      avgScore: average(quizScored),
      passRate: rate(quizDecided.filter((a) => a.passed).length, quizDecided.length),
    },
    exams: {
      gradedAttemptsInPeriod: exams.length,
      avgScore: average(exams.map((a) => a.scorePercent ?? 0)),
      passRate: rate(examDecided.filter((a) => a.passed).length, examDecided.length),
    },
    certificates: { issuedInPeriod: input.certificatesIssuedAt.filter((d) => inPeriod(d, p)).length },
    weekly: weeklySeries(p, {
      enrolledAt: input.enrollments.map((e) => e.enrolledAt),
      completedAt: input.enrollments.map((e) => e.completedAt),
      activity,
    }),
  };
}

/* ───────────────────────────── one course ───────────────────────────── */

export type LessonRecord = { id: string; title: string; sortOrder: number; contentType: string; module: string | null };

export type WatchSample = { watchedSeconds: number; durationSeconds: number };

/** Mean share of the video watched, per viewer capped at 100%; null with no samples. */
export function watchPercent(samples: Iterable<WatchSample>): number | null {
  const xs: number[] = [];
  for (const s of samples) if (s.durationSeconds > 0) xs.push(Math.min(100, (Math.max(0, s.watchedSeconds) / s.durationSeconds) * 100));
  return average(xs);
}

export type LessonFunnelRow = {
  lessonId: string;
  title: string;
  module: string | null;
  position: number;
  contentType: string;
  started: number;
  completed: number;
  completionRate: number | null;
  dropOffFromPrevious: number | null;
  avgVideoWatchPercent: number | null;
};

/** Lessons in course order (sortOrder, then id: the order learners follow). */
export function lessonFunnel(
  lessons: readonly LessonRecord[],
  counts: ReadonlyMap<string, { started: number; completed: number }>,
  watch: ReadonlyMap<string, readonly WatchSample[]>,
  enrollments: number
): LessonFunnelRow[] {
  let previous: number | null = null;
  return orderLessons(lessons).map((l, i) => {
    const c = counts.get(l.id) ?? { started: 0, completed: 0 };
    const row: LessonFunnelRow = {
      lessonId: l.id,
      title: l.title,
      module: l.module,
      position: i + 1,
      contentType: l.contentType,
      started: c.started,
      completed: c.completed,
      completionRate: rate(c.completed, enrollments),
      dropOffFromPrevious: previous === null ? null : previous - c.completed,
      avgVideoWatchPercent: watchPercent(watch.get(l.id) ?? []),
    };
    previous = c.completed;
    return row;
  });
}

export type CourseAnalytics = {
  period: { from: string; to: string };
  summary: CourseRow;
  progressDistribution: Array<{ bucket: ProgressBucket; count: number }>;
  lessons: LessonFunnelRow[];
  quizzes: QuizBreakdownRow[];
  weekly: WeeklyPoint[];
  atRiskLearners: number;
};

export type CourseDetailInput = {
  course: CourseRecord;
  period: Period;
  now: Date;
  inactiveDays: number;
  lessons: readonly LessonRecord[];
  lessonCounts: ReadonlyMap<string, { started: number; completed: number }>;
  watch: ReadonlyMap<string, readonly WatchSample[]>;
  /** This course's enrolments (in scope). */
  enrollments: readonly EnrollmentFact[];
  /** The course's quizzes, in lesson order. */
  quizzes: ReadonlyArray<{ id: string; title: string }>;
  /** Submitted attempts at those quizzes by the enrolled learners, all time. */
  quizAttempts: readonly QuizAttemptRow[];
  /** This course's lesson-progress rows touched in the period. */
  lessonStamps: readonly LessonStamp[];
};

export function computeCourseDetail(input: CourseDetailInput): CourseAnalytics {
  const p = input.period;
  const quizIds = new Set(input.quizzes.map((q) => q.id));
  const attempts = input.quizAttempts.filter((a) => quizIds.has(a.quizId));
  const facts = quizFactsFromAttempts(attempts);
  const activity: ActivityEvent[] = [
    ...stampEvents(input.lessonStamps.filter((s) => s.courseId === input.course.id)),
    ...attempts.map((a) => ({ clientId: a.clientId, at: a.submittedAt })),
  ];
  const factsByClient = groupInto(facts, (f) => f.clientId);
  let atRisk = 0;
  for (const e of input.enrollments) {
    const mine = factsByClient.get(e.clientId) ?? [];
    const reasons = enrollmentRisk(
      {
        learnerStatus: e.learnerStatus,
        courseStatus: input.course.status,
        enrolledAt: e.enrolledAt,
        completedAt: e.completedAt,
        lessonsOpened: e.lessonsOpened,
        lastActivityAt: courseActivityAt(e, mine),
        quizzes: mine,
      },
      input.now,
      input.inactiveDays
    );
    if (reasons.length) atRisk++;
  }
  return {
    period: { from: p.from.toISOString(), to: p.to.toISOString() },
    summary: courseRow({ course: input.course, enrollments: input.enrollments, quizFacts: facts, activity }, p),
    progressDistribution: progressDistribution(input.enrollments.map((e) => e.progressPercent)),
    lessons: lessonFunnel(input.lessons, input.lessonCounts, input.watch, input.enrollments.length),
    quizzes: quizBreakdown(input.quizzes, attempts),
    weekly: weeklySeries(p, {
      enrolledAt: input.enrollments.map((e) => e.enrolledAt),
      completedAt: input.enrollments.map((e) => e.completedAt),
      activity,
    }),
    atRiskLearners: atRisk,
  };
}

/* ───────────────────────────── one learner ───────────────────────────── */

export type LearnerCourseRow = {
  courseId: string;
  title: string;
  courseStatus: string;
  enrolledAt: string;
  progressPercent: number;
  lessonsCompleted: number;
  lessonsTotal: number;
  completedAt: string | null;
  daysToComplete: number | null;
  lastActivityAt: string | null;
  avgQuizScore: number | null;
  atRisk: boolean;
  riskReasons: RiskReason[];
};

export type LearnerAnalytics = {
  learner: {
    id: string;
    externalId: string | null;
    firstName: string | null;
    lastName: string | null;
    email: string;
    status: string;
    managedExternally: boolean;
    createdAt: string;
    lastLoginAt: string | null;
  };
  courses: LearnerCourseRow[];
  quizzes: { attempts: number; avgScore: number | null; passRate: number | null; quizzesPassed: number };
  exams: Array<{ examId: string; title: string; attempts: number; bestScore: number | null; passed: boolean }>;
  assignments: { submitted: number; graded: number; avgGradePercent: number | null };
  certificates: Array<{ serial: string; name: string; courseId: string | null; issuedAt: string }>;
  videoWatchedSeconds: number;
  lastActiveAt: string | null;
  atRisk: boolean;
  riskReasons: RiskReason[];
};

export type LearnerDetailInput = {
  learner: LearnerRecord;
  now: Date;
  inactiveDays: number;
  courses: ReadonlyArray<{ course: CourseRecord; enrollment: EnrollmentFact; lessonsTotal: number }>;
  /** The learner's submitted quiz attempts, all quizzes. */
  quizAttempts: readonly QuizAttemptRow[];
  quizCourses: QuizCourseMap;
  /** The learner's submitted exam attempts; `graded` = final score set. */
  examAttempts: ReadonlyArray<{ examId: string; title: string; submittedAt: Date; scorePercent: number | null; passed: boolean | null; graded: boolean }>;
  /** gradePercent = points / maxPoints × 100 once graded. */
  submissions: ReadonlyArray<{ submittedAt: Date; gradePercent: number | null }>;
  certificates: ReadonlyArray<{ serial: string; name: string; courseId: string | null; issuedAt: Date }>;
  /** Library (FILE lesson) video watch time. */
  libraryWatchedSeconds: number;
  /** Other activity: last library view, last sign-in session. */
  otherActivity: ReadonlyArray<Date | null>;
};

export function computeLearnerDetail(input: LearnerDetailInput): LearnerAnalytics {
  const { learner, now, inactiveDays } = input;
  const facts = quizFactsFromAttempts(input.quizAttempts);
  const courses = [...input.courses]
    .sort((a, b) => b.enrollment.enrolledAt.getTime() - a.enrollment.enrolledAt.getTime() || (a.course.id < b.course.id ? -1 : 1))
    .map(({ course, enrollment: e, lessonsTotal }): LearnerCourseRow => {
      const courseFacts = quizzesOfCourse(facts, course.id, input.quizCourses);
      const reasons = riskOfEnrollment({ ...e, learnerStatus: learner.status }, course.status, facts, input.quizCourses, now, inactiveDays);
      return {
        courseId: course.id,
        title: course.title,
        courseStatus: course.status,
        enrolledAt: e.enrolledAt.toISOString(),
        progressPercent: e.progressPercent,
        lessonsCompleted: e.lessonsCompleted,
        lessonsTotal,
        completedAt: isoOrNull(e.completedAt),
        daysToComplete: daysToComplete(e.enrolledAt, e.completedAt),
        lastActivityAt: isoOrNull(courseActivityAt(e, courseFacts)),
        avgQuizScore: summarizeQuizFacts(courseFacts).avgScore,
        atRisk: reasons.length > 0,
        riskReasons: reasons,
      };
    });
  const risk = combineRisk(courses.map((c) => c.riskReasons));
  const quiz = summarizeQuizFacts(facts);

  const examsById = new Map<string, { examId: string; title: string; attempts: number; bestScore: number | null; passed: boolean }>();
  for (const a of input.examAttempts) {
    if (!a.graded || a.scorePercent === null) continue;
    const row = examsById.get(a.examId) ?? { examId: a.examId, title: a.title, attempts: 0, bestScore: null, passed: false };
    row.attempts++;
    row.bestScore = row.bestScore === null ? a.scorePercent : Math.max(row.bestScore, a.scorePercent);
    if (a.passed === true) row.passed = true;
    examsById.set(a.examId, row);
  }
  const exams = [...examsById.values()]
    .map((r) => ({ ...r, bestScore: round1(r.bestScore) }))
    .sort((a, b) => textCollator.compare(a.title, b.title) || (a.examId < b.examId ? -1 : 1));

  const grades = input.submissions.flatMap((s) => (s.gradePercent === null ? [] : [s.gradePercent]));
  let videoWatchedSeconds = input.libraryWatchedSeconds;
  for (const c of input.courses) videoWatchedSeconds += c.enrollment.watchedSeconds;

  const lastActiveAt = latestOf([
    learnerLastActive({ lastLoginAt: learner.lastLoginAt, other: latestOf(input.otherActivity), enrollments: input.courses.map((c) => c.enrollment), quizFacts: facts }),
    ...input.examAttempts.map((a) => a.submittedAt),
    ...input.submissions.map((s) => s.submittedAt),
  ]);

  return {
    learner: {
      id: learner.id,
      externalId: learner.externalId,
      firstName: learner.firstName,
      lastName: learner.lastName,
      email: learner.email,
      status: learner.status,
      managedExternally: learner.managedExternally,
      createdAt: learner.createdAt.toISOString(),
      lastLoginAt: isoOrNull(learner.lastLoginAt),
    },
    courses,
    quizzes: { attempts: quiz.attempts, avgScore: quiz.avgScore, passRate: quiz.passRate, quizzesPassed: facts.filter((f) => f.passed > 0).length },
    exams,
    assignments: { submitted: input.submissions.length, graded: grades.length, avgGradePercent: average(grades) },
    certificates: [...input.certificates]
      .sort((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime())
      .map((c) => ({ serial: c.serial, name: c.name, courseId: c.courseId, issuedAt: c.issuedAt.toISOString() })),
    videoWatchedSeconds,
    lastActiveAt: isoOrNull(lastActiveAt),
    atRisk: risk.atRisk,
    riskReasons: risk.riskReasons,
  };
}
