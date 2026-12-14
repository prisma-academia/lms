import { z } from "zod";
import {
  COURSE_SORTS,
  DEFAULT_INACTIVE_DAYS,
  LEARNER_SORTS,
  PERIOD_PROBLEM_MESSAGES,
  PROGRESS_BUCKETS,
  RISK_REASONS,
  resolvePeriod,
} from "@/lib/analytics/metrics";

/**
 * Query and response schemas for /api/v1/analytics/** (./operations-analytics.ts).
 * Handlers parse queries with these; the response schemas document what the
 * pure functions in lib/analytics/metrics.ts return (lib/analytics/load.ts is
 * typed against them, so they cannot drift).
 */

const iso = z.string().describe("ISO 8601 date-time");
const isoNullable = iso.nullable();
const id = z.string().min(1).max(64);
const int = z.number().int();
const pct = (what: string) => z.number().nullable().describe(`${what}: 0–100, one decimal; null when there is nothing to divide by.`);
const avg = (what: string) => z.number().nullable().describe(`${what}; one decimal; null with no data.`);

/* ───────────────────────────── queries ───────────────────────────── */

const bound = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const periodFields = {
  from: bound.optional().describe("Start of the period: an ISO date (start of that UTC day) or date-time. Default: `to` minus 30 days."),
  to: bound.optional().describe("End of the period: an ISO date (end of that UTC day) or date-time. Default: now. At most 366 days after `from`."),
  group_id: id.optional().describe("Only learners in this group (cohort)."),
};

const inactiveDays = z.coerce
  .number()
  .int()
  .min(1)
  .max(365)
  .default(DEFAULT_INACTIVE_DAYS)
  .describe(`Days without course activity before an unfinished enrolment counts as inactive, 1–365 (default ${DEFAULT_INACTIVE_DAYS}).`);

const listFields = {
  order: z.enum(["asc", "desc"]).default("desc").describe("Sort direction (default desc). Empty values sort last either way."),
  limit: z.coerce.number().int().min(1).max(100).default(25).describe("Page size, 1–100 (default 25)."),
  cursor: z
    .string()
    .regex(/^\d{1,9}$/, "Pass back the meta.nextCursor of the previous page unchanged.")
    .optional()
    .describe("The `meta.nextCursor` of the previous page. Opaque: pass it back unchanged with the same filters and sort."),
};

/** Adds the period rules: from ≤ to, at most 366 days. */
function withPeriodRules<T extends z.ZodObject>(schema: T): T {
  const problem = (v: unknown) => resolvePeriod(v as { from?: string; to?: string }, new Date()).problem;
  return schema
    .refine((v) => problem(v) !== "order", { message: PERIOD_PROBLEM_MESSAGES.order, path: ["from"] })
    .refine((v) => problem(v) !== "too_long", { message: PERIOD_PROBLEM_MESSAGES.too_long, path: ["to"] });
}

export const AnalyticsOverviewQuery = withPeriodRules(z.object({ ...periodFields }));

export const CourseAnalyticsListQuery = withPeriodRules(
  z.object({
    ...periodFields,
    status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional().describe("Only courses with this status (default: all)."),
    sort: z.enum(COURSE_SORTS).default("enrollments").describe("Sort field (default enrollments)."),
    ...listFields,
  })
);

export const CourseAnalyticsQuery = withPeriodRules(z.object({ ...periodFields, inactive_days: inactiveDays }));

export const LearnerAnalyticsListQuery = withPeriodRules(
  z.object({
    ...periodFields,
    course_id: id.optional().describe("Only learners enrolled on this course; their enrolment, quiz, certificate and risk figures then cover this course only."),
    at_risk: z.stringbool().optional().describe("true: only learners at risk. false or absent: everyone."),
    inactive_days: inactiveDays,
    status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
    sort: z.enum(LEARNER_SORTS).default("lastActiveAt").describe("Sort field (default lastActiveAt). name = last name, first name, email."),
    ...listFields,
  })
);

export const LearnerAnalyticsQuery = z.object({ inactive_days: inactiveDays });

/* ───────────────────────────── responses ───────────────────────────── */

const Period = z.object({ from: iso, to: iso }).describe("The resolved period, inclusive.");

const Weekly = z
  .array(
    z.object({
      weekStart: z.string().describe("Monday of the week (UTC), YYYY-MM-DD."),
      enrollments: int.describe("Enrolments made that week, inside the period."),
      completions: int.describe("Enrolments completed that week, inside the period."),
      activeLearners: int.describe("Learners with activity that week, inside the period."),
    })
  )
  .describe("One point per week covering the period; the first and last weeks can be partial.");

const RiskReasons = z
  .array(z.enum(RISK_REASONS))
  .describe(
    "inactive: no course activity (lesson progress, quiz attempts) for inactive_days since the later of enrolment and the last activity; not_started: enrolled over 7 days ago, no lesson opened; failing_quizzes: 2+ failed attempts at one of the course's quizzes and no pass."
  );

export const AnalyticsOverview = z.object({
  period: Period,
  learners: z.object({
    total: int,
    active: int.describe("Status ACTIVE (snapshot)."),
    suspended: int,
    managedExternally: int.describe("Accounts owned by the academy's portal (SSO / API)."),
    newInPeriod: int.describe("Learner accounts created in the period."),
    activeInPeriod: int.describe("Learners with any activity in the period: lesson opened, completed or watched, library video watched, quiz / assignment / exam submitted, or signed in."),
  }),
  enrollments: z.object({
    total: int,
    newInPeriod: int,
    completed: int.describe("Completed enrolments (snapshot)."),
    completedInPeriod: int,
    completionRate: pct("completed / total"),
    avgProgress: avg("Mean progressPercent over enrolments (snapshot)"),
  }),
  courses: z.object({
    published: int.describe("Published courses in the academy (not narrowed by group_id)."),
    withEnrollments: int.describe("Courses with at least one enrolment in scope."),
  }),
  quizzes: z.object({
    attemptsInPeriod: int.describe("Quiz attempts submitted in the period."),
    avgScore: avg("Mean score % of the graded ones"),
    passRate: pct("passed / attempts with a pass/fail decision"),
  }),
  exams: z.object({
    gradedAttemptsInPeriod: int.describe("Exam attempts by learners (not external PIN-only candidates) submitted in the period with a final score."),
    avgScore: avg("Mean score %"),
    passRate: pct("passed / graded attempts with a pass/fail decision"),
  }),
  certificates: z.object({ issuedInPeriod: int }),
  weekly: Weekly,
});

export const CourseAnalyticsRow = z.object({
  courseId: z.string(),
  title: z.string(),
  status: z.string(),
  enrollments: int.describe("Enrolments in scope (snapshot)."),
  newEnrollments: int.describe("Enrolments made in the period."),
  activeLearners: int.describe("Learners with course activity (lesson progress, quiz attempts) in the period."),
  completions: int.describe("Completed enrolments (snapshot)."),
  completionsInPeriod: int,
  completionRate: pct("completions / enrollments"),
  avgProgress: avg("Mean progressPercent"),
  medianDaysToComplete: avg("Median days from enrolment to completion, over completed enrolments"),
  avgQuizScore: avg("Mean score % of graded attempts at the course's quizzes by its learners, all time"),
  quizPassRate: pct("Passed / decided attempts at the course's quizzes, all time"),
  lastActivityAt: isoNullable.describe("Latest course activity by any of its learners in scope."),
});

export const CourseAnalytics = z.object({
  period: Period,
  summary: CourseAnalyticsRow,
  progressDistribution: z
    .array(z.object({ bucket: z.enum(PROGRESS_BUCKETS), count: int }))
    .describe("Enrolments by progressPercent: 0, 1-25, 26-50, 51-75, 76-99, 100."),
  lessons: z
    .array(
      z.object({
        lessonId: z.string(),
        title: z.string(),
        module: z.string().nullable(),
        position: int.describe("1-based place in course order."),
        contentType: z.string(),
        started: int.describe("Learners who opened the lesson."),
        completed: int,
        completionRate: pct("completed / course enrolments"),
        dropOffFromPrevious: int.nullable().describe("The previous lesson's completed minus this lesson's; null for the first lesson."),
        avgVideoWatchPercent: avg("Video lessons with a known duration: mean share watched per viewer, capped at 100"),
      })
    )
    .describe("Every lesson, in the order learners take them."),
  quizzes: z.array(
    z.object({
      quizId: z.string(),
      title: z.string(),
      attempts: int.describe("Submitted attempts, all time."),
      learners: int,
      avgScore: avg("Mean score % of graded attempts"),
      passRate: pct("passed / decided attempts"),
      avgAttemptsToPass: avg("Mean attempts needed to pass, over learners who passed"),
    })
  ),
  weekly: Weekly,
  atRiskLearners: int.describe("Enrolled learners whose enrolment on this course is at risk (see inactive_days)."),
});

export const LearnerAnalyticsRow = z.object({
  learnerId: z.string(),
  externalId: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string(),
  status: z.string(),
  enrollments: int,
  completedCourses: int,
  avgProgress: avg("Mean progressPercent over enrolments"),
  lessonsCompleted: int,
  lessonsCompletedInPeriod: int,
  avgQuizScore: avg("Mean score % of graded quiz attempts, all time"),
  quizPassRate: pct("passed / decided quiz attempts, all time"),
  certificates: int,
  lastActiveAt: isoNullable.describe("Latest activity of any kind, or sign-in."),
  activeInPeriod: z.boolean(),
  atRisk: z.boolean().describe("Some unfinished enrolment on a published course is at risk. Suspended learners never are."),
  riskReasons: RiskReasons,
});

export const LearnerAnalytics = z.object({
  learner: z.object({
    id: z.string(),
    externalId: z.string().nullable(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    email: z.string(),
    status: z.string(),
    managedExternally: z.boolean(),
    createdAt: iso,
    lastLoginAt: isoNullable,
  }),
  courses: z.array(
    z.object({
      courseId: z.string(),
      title: z.string(),
      courseStatus: z.string(),
      enrolledAt: iso,
      progressPercent: int,
      lessonsCompleted: int,
      lessonsTotal: int,
      completedAt: isoNullable,
      daysToComplete: avg("Days from enrolment to completion"),
      lastActivityAt: isoNullable,
      avgQuizScore: avg("Mean score % of graded attempts at this course's quizzes"),
      atRisk: z.boolean(),
      riskReasons: RiskReasons,
    })
  ),
  quizzes: z.object({
    attempts: int.describe("Submitted attempts, all quizzes."),
    avgScore: avg("Mean score % of graded attempts"),
    passRate: pct("passed / decided attempts"),
    quizzesPassed: int.describe("Distinct quizzes passed at least once."),
  }),
  exams: z.array(
    z.object({
      examId: z.string(),
      title: z.string(),
      attempts: int.describe("Graded attempts."),
      bestScore: avg("Best score %"),
      passed: z.boolean(),
    })
  ),
  assignments: z.object({
    submitted: int,
    graded: int,
    avgGradePercent: avg("Mean of points / maxPoints × 100 over graded submissions"),
  }),
  certificates: z.array(z.object({ serial: z.string(), name: z.string(), courseId: z.string().nullable(), issuedAt: iso })),
  videoWatchedSeconds: int.describe("Seconds of video actually played (course and library videos). The only time measure: general time on page is not tracked."),
  lastActiveAt: isoNullable,
  atRisk: z.boolean(),
  riskReasons: RiskReasons,
});
