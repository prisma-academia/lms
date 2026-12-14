/**
 * Performance analytics (/api/v1/analytics/**).
 *
 * Part 1, always: the pure functions in lib/analytics/metrics.ts on synthetic
 * data (rates and zero denominators, progress buckets, median days to
 * complete, periods, Monday-UTC weekly bucketing and its edges, activity
 * windows, every at-risk rule, sorting and offset paging, the overview /
 * course / learner computations) and the query schemas' rules.
 *
 * Part 2, with --db: a throwaway academy (a published course with 3 lessons,
 * 4 learners at known progress, a quiz with attempts, a group and a
 * certificate) read back through the loaders and through the real route
 * handlers with an API key, compared with hand-computed numbers. Everything is
 * deleted in `finally`. Skipped with a message when the database cannot be
 * reached.
 *
 *   npm run verify:analytics [-- --db]
 */
import {
  DAY_MS,
  average,
  averageOf,
  avgAttemptsToPass,
  buildCourseRows,
  buildLearnerRows,
  combineRisk,
  computeCourseDetail,
  computeLearnerDetail,
  computeOverview,
  daysToComplete,
  enrollmentRisk,
  activeLearnerIds,
  inPeriod,
  isoDay,
  lessonFunnel,
  median,
  medianDaysToComplete,
  mondayUTC,
  offsetPage,
  progressBucket,
  progressDistribution,
  quizCourseMap,
  quizFactsFromAttempts,
  quizFactsFromGroups,
  quizIdOf,
  rate,
  resolvePeriod,
  riskOfEnrollment,
  round1,
  sortCourseRows,
  sortLearnerRows,
  stampEvents,
  summarizeQuizFacts,
  watchPercent,
  weekStarts,
  weeklySeries,
  type CourseRow,
  type EnrollmentFact,
  type LearnerRecord,
  type LearnerRow,
  type Period,
  type QuizAttemptRow,
  type RiskInput,
} from "../lib/analytics/metrics";
import {
  AnalyticsOverviewQuery,
  CourseAnalyticsListQuery,
  CourseAnalyticsQuery,
  LearnerAnalyticsListQuery,
  LearnerAnalyticsQuery,
} from "../lib/api/v1/analytics-schemas";

let failures = 0;
let passes = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) passes++;
  else {
    failures++;
    console.error(`✗ ${name}`, extra === undefined ? "" : JSON.stringify(extra));
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const NOW = new Date("2026-12-14T12:00:00.000Z"); // a Monday
const at = (iso: string) => new Date(iso);
const ago = (days: number, from = NOW) => new Date(from.getTime() - days * DAY_MS);

function fact(over: Partial<EnrollmentFact> & Pick<EnrollmentFact, "id" | "courseId" | "clientId">): EnrollmentFact {
  return {
    learnerStatus: "ACTIVE",
    enrolledAt: ago(30),
    completedAt: null,
    progressPercent: 0,
    lessonsOpened: 0,
    lessonsCompleted: 0,
    lastLessonActivityAt: null,
    watchedSeconds: 0,
    ...over,
  };
}

function learner(id: string, over: Partial<LearnerRecord> = {}): LearnerRecord {
  return {
    id,
    externalId: null,
    firstName: id.toUpperCase(),
    lastName: null,
    email: `${id}@example.com`,
    status: "ACTIVE",
    managedExternally: false,
    createdAt: ago(100),
    lastLoginAt: null,
    ...over,
  };
}

/* ───────────────────────────── numbers ───────────────────────────── */

function numbers() {
  check("rate 1/3", rate(1, 3) === 33.3, rate(1, 3));
  check("rate 2/3", rate(2, 3) === 66.7, rate(2, 3));
  check("rate zero denominator → null", rate(0, 0) === null && rate(5, 0) === null);
  check("rate 0/4 → 0", rate(0, 4) === 0);
  check("rate full", rate(4, 4) === 100);
  check("round1", round1(33.25) === 33.3 && round1(10) === 10 && round1(null) === null && round1(Number.NaN) === null);
  check("average", average([1, 2, 2]) === 1.7, average([1, 2, 2]));
  check("average empty → null", average([]) === null);
  check("averageOf zero count → null", averageOf(0, 0) === null && averageOf(90, 2) === 45);
  check("median odd", median([5, 1, 3]) === 3);
  check("median even", median([4, 1, 3, 2]) === 2.5);
  check("median empty", median([]) === null);
}

/* ───────────────────────────── progress ───────────────────────────── */

function progress() {
  const cases: Array<[number, string]> = [
    [0, "0"], [-3, "0"], [0.4, "0"], [1, "1-25"], [25, "1-25"], [26, "26-50"], [50, "26-50"],
    [51, "51-75"], [75, "51-75"], [76, "76-99"], [99, "76-99"], [99.4, "76-99"], [100, "100"], [130, "100"],
  ];
  for (const [p, b] of cases) check(`bucket ${p} → ${b}`, progressBucket(p) === b, progressBucket(p));
  const dist = progressDistribution([0, 0, 10, 40, 60, 80, 100, 100, 100]);
  check(
    "distribution in fixed order with zeros kept",
    same(dist, [
      { bucket: "0", count: 2 },
      { bucket: "1-25", count: 1 },
      { bucket: "26-50", count: 1 },
      { bucket: "51-75", count: 1 },
      { bucket: "76-99", count: 1 },
      { bucket: "100", count: 3 },
    ]),
    dist
  );
  check("distribution of nothing is all zeros", progressDistribution([]).every((b) => b.count === 0) && progressDistribution([]).length === 6);

  const e = (enrolled: string, completed: string | null) => ({ enrolledAt: at(enrolled), completedAt: completed ? at(completed) : null });
  check(
    "median days, odd count",
    medianDaysToComplete([e("2026-11-01T00:00:00Z", "2026-11-03T00:00:00Z"), e("2026-11-01T00:00:00Z", "2026-11-05T00:00:00Z"), e("2026-11-01T00:00:00Z", "2026-11-11T00:00:00Z"), e("2026-11-01T00:00:00Z", null)]) === 4
  );
  check(
    "median days, even count",
    medianDaysToComplete([e("2026-11-01T00:00:00Z", "2026-11-03T00:00:00Z"), e("2026-11-01T00:00:00Z", "2026-11-05T00:00:00Z"), e("2026-11-01T00:00:00Z", "2026-11-07T00:00:00Z"), e("2026-11-01T00:00:00Z", "2026-11-11T00:00:00Z")]) === 5
  );
  check("median days, fractional, one decimal", medianDaysToComplete([e("2026-11-01T00:00:00Z", "2026-11-02T12:00:00Z")]) === 1.5);
  check("median days, none completed → null", medianDaysToComplete([e("2026-11-01T00:00:00Z", null)]) === null);
  check("median days, completion before enrolment clamps to 0", medianDaysToComplete([e("2026-11-05T00:00:00Z", "2026-11-01T00:00:00Z")]) === 0);
  check("daysToComplete", daysToComplete(at("2026-11-01T00:00:00Z"), at("2026-11-11T06:00:00Z")) === 10.3 && daysToComplete(NOW, null) === null);
}

/* ───────────────────────────── periods and weeks ───────────────────────────── */

function periods() {
  const def = resolvePeriod({}, NOW);
  check("default period: to = now, from = 30 days earlier", def.period?.to.getTime() === NOW.getTime() && def.period?.from.getTime() === ago(30).getTime());
  const onlyTo = resolvePeriod({ to: "2026-06-30" }, NOW);
  check("date-only to = end of that UTC day", onlyTo.period?.to.toISOString() === "2026-06-30T23:59:59.999Z", onlyTo.period);
  check("from defaults to to − 30 days", onlyTo.period?.from.toISOString() === "2026-05-31T23:59:59.999Z", onlyTo.period);
  const dates = resolvePeriod({ from: "2026-01-01", to: "2026-01-31" }, NOW);
  check("date-only from = start of that UTC day", dates.period?.from.toISOString() === "2026-01-01T00:00:00.000Z");
  check("from after to → order", resolvePeriod({ from: "2026-02-01", to: "2026-01-01" }, NOW).problem === "order");
  check("367 days → too_long", resolvePeriod({ from: "2025-01-01T00:00:00Z", to: "2026-01-03T00:00:00Z" }, NOW).problem === "too_long");
  check("366 days exactly is allowed", resolvePeriod({ from: "2024-01-01T00:00:00Z", to: "2025-01-01T00:00:00Z" }, NOW).problem === null);
  check("a whole leap year by dates is allowed", resolvePeriod({ from: "2024-01-01", to: "2024-12-31" }, NOW).problem === null);
  check("from in the future with no to → order", resolvePeriod({ from: "2027-01-01" }, NOW).problem === "order");
  check("date-time with offset", resolvePeriod({ from: "2026-12-01T09:00:00+01:00", to: "2026-12-02T00:00:00Z" }, NOW).period?.from.toISOString() === "2026-12-01T08:00:00.000Z");

  const p: Period = { from: at("2026-12-01T00:00:00Z"), to: at("2026-12-07T23:59:59.999Z") };
  check("inPeriod: from edge included", inPeriod(p.from, p));
  check("inPeriod: to edge included", inPeriod(p.to, p));
  check("inPeriod: 1 ms before from excluded", !inPeriod(new Date(p.from.getTime() - 1), p));
  check("inPeriod: 1 ms after to excluded", !inPeriod(new Date(p.to.getTime() + 1), p));
  check("inPeriod: null excluded", !inPeriod(null, p));

  check("Monday of a Sunday is 6 days back", isoDay(mondayUTC(at("2026-12-13T23:30:00Z"))) === "2026-12-07");
  check("Monday of Monday 00:00 is itself", isoDay(mondayUTC(at("2026-12-07T00:00:00Z"))) === "2026-12-07");
  check("Monday of Monday 23:59 is itself", isoDay(mondayUTC(at("2026-12-07T23:59:59Z"))) === "2026-12-07");
  check("Monday across a year boundary", isoDay(mondayUTC(at("2027-01-01T10:00:00Z"))) === "2026-12-28");
  check("UTC, not local: Sunday 23:30 UTC stays in the previous week", isoDay(mondayUTC(at("2026-12-06T23:30:00-00:00"))) === "2026-11-30");

  const span: Period = { from: at("2026-12-03T10:00:00Z"), to: at("2026-12-21T08:00:00Z") };
  check("week starts cover the period", same(weekStarts(span).map(isoDay), ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"]), weekStarts(span).map(isoDay));
  check("one-day period → one week", weekStarts({ from: at("2026-12-09T00:00:00Z"), to: at("2026-12-09T23:00:00Z") }).length === 1);

  const w = weeklySeries(span, {
    enrolledAt: [at("2026-12-03T09:59:59Z"), at("2026-12-03T10:00:00Z"), at("2026-12-08T00:00:00Z"), at("2026-12-21T08:00:00Z"), at("2026-12-21T08:00:01Z")],
    completedAt: [null, at("2026-12-14T00:00:00Z"), at("2026-12-20T23:59:59Z")],
    activity: [
      { clientId: "a", at: at("2026-12-04T00:00:00Z") },
      { clientId: "a", at: at("2026-12-05T00:00:00Z") },
      { clientId: "b", at: at("2026-12-06T23:59:59Z") },
      { clientId: "a", at: at("2026-12-07T00:00:00Z") },
      { clientId: "c", at: at("2026-12-01T00:00:00Z") }, // before the period
    ],
  });
  check("weekly: 4 points with Monday dates", same(w.map((x) => x.weekStart), ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"]));
  check("weekly: enrolment just before from is left out, at from is in", w[0].enrollments === 1, w);
  check("weekly: enrolment exactly at to counts, 1 s later does not", w[3].enrollments === 1, w);
  check("weekly: completions bucketed by week, Sunday 23:59 in its own week", w[2].completions === 2 && w[1].completions === 0, w);
  check("weekly: a learner counts once per week", w[0].activeLearners === 2 && w[1].activeLearners === 1, w);
  check("weekly: activity before the period is ignored", w.reduce((n, x) => n + x.activeLearners, 0) === 3, w);

  const events = [
    { clientId: "a", at: at("2026-12-10T00:00:00Z") },
    { clientId: "b", at: at("2026-11-01T00:00:00Z") },
    { clientId: "c", at: at("2026-12-11T00:00:00Z") },
  ];
  const ids = activeLearnerIds(events, span);
  check("active learners: inside the window only", ids.has("a") && ids.has("c") && !ids.has("b") && ids.size === 2);
  check("active learners: limited to a scope", activeLearnerIds(events, span, new Set(["a"])).size === 1);
  const stamps = stampEvents([
    { clientId: "a", courseId: "c1", startedAt: at("2026-12-01T00:00:00Z"), completedAt: null, mediaUpdatedAt: at("2026-12-02T00:00:00Z") },
    { clientId: "b", courseId: "c1", startedAt: null, completedAt: null, mediaUpdatedAt: null },
  ]);
  check("lesson stamps → one event per timestamp", stamps.length === 2 && stamps.every((s) => s.clientId === "a" && s.courseId === "c1"));
}

/* ───────────────────────────── quizzes ───────────────────────────── */

function quizzes() {
  const rows: QuizAttemptRow[] = [
    { clientId: "a", quizId: "q1", submittedAt: at("2026-12-02T00:00:00Z"), scorePercent: 90, passed: true },
    { clientId: "a", quizId: "q1", submittedAt: at("2026-12-01T00:00:00Z"), scorePercent: 40, passed: false },
    { clientId: "b", quizId: "q1", submittedAt: at("2026-12-01T00:00:00Z"), scorePercent: 80, passed: true },
    { clientId: "c", quizId: "q1", submittedAt: at("2026-12-01T00:00:00Z"), scorePercent: 10, passed: false },
    { clientId: "c", quizId: "q1", submittedAt: at("2026-12-02T00:00:00Z"), scorePercent: 20, passed: false },
    { clientId: "c", quizId: "q1", submittedAt: at("2026-12-03T00:00:00Z"), scorePercent: null, passed: null }, // waiting for a grade
  ];
  const facts = quizFactsFromAttempts(rows);
  const a = facts.find((f) => f.clientId === "a");
  const c = facts.find((f) => f.clientId === "c");
  check("facts per learner and quiz", facts.length === 3);
  check("fact sums", a?.submitted === 2 && a.passed === 1 && a.failed === 1 && a.scored === 2 && a.scoreSum === 130 && a.lastSubmittedAt?.toISOString() === "2026-12-02T00:00:00.000Z", a);
  check("ungraded attempt counts as submitted, not scored or decided", c?.submitted === 3 && c.scored === 2 && c.failed === 2 && c.passed === 0, c);
  const s = summarizeQuizFacts(facts);
  check("summary: attempts include ungraded", s.attempts === 6);
  check("summary: avg score over graded only", s.avgScore === 48, s);
  check("summary: pass rate over decided only", s.passRate === 40, s);
  check("summary of nothing → nulls", same(summarizeQuizFacts([]), { attempts: 0, avgScore: null, passRate: null }));
  check("avg attempts to pass: a=2 (unsorted input), b=1, c never → 1.5", avgAttemptsToPass(rows) === 1.5, avgAttemptsToPass(rows));
  check("avg attempts to pass: nobody passed → null", avgAttemptsToPass(rows.filter((r) => r.clientId === "c")) === null);

  const grouped = quizFactsFromGroups([
    { clientId: "a", quizId: "q1", passed: false, count: 2, scored: 2, scoreSum: 60, lastSubmittedAt: at("2026-12-01T00:00:00Z") },
    { clientId: "a", quizId: "q1", passed: true, count: 1, scored: 1, scoreSum: 95, lastSubmittedAt: at("2026-12-03T00:00:00Z") },
    { clientId: "a", quizId: "q1", passed: null, count: 1, scored: 0, scoreSum: 0, lastSubmittedAt: at("2026-12-04T00:00:00Z") },
  ]);
  check("groupBy rows merge into one fact", grouped.length === 1 && grouped[0].submitted === 4 && grouped[0].failed === 2 && grouped[0].passed === 1 && grouped[0].scored === 3, grouped);
  check("merged fact keeps the latest submit", grouped[0].lastSubmittedAt?.toISOString() === "2026-12-04T00:00:00.000Z");

  check("quizIdOf", quizIdOf({ quizId: "q1" }) === "q1" && quizIdOf({}) === null && quizIdOf(null) === null && quizIdOf("x") === null && quizIdOf({ quizId: 3 }) === null);
  const map = quizCourseMap([
    { courseId: "c1", contentJson: { quizId: "q1" } },
    { courseId: "c2", contentJson: { quizId: "q1" } },
    { courseId: "c1", contentJson: { quizId: "q1" } },
    { courseId: "c1", contentJson: {} },
  ]);
  check("quiz → courses, de-duplicated", same(map.get("q1"), ["c1", "c2"]) && map.size === 1);
}

/* ───────────────────────────── risk ───────────────────────────── */

function risk() {
  const base: RiskInput = {
    learnerStatus: "ACTIVE",
    courseStatus: "PUBLISHED",
    enrolledAt: ago(3),
    completedAt: null,
    lessonsOpened: 1,
    lastActivityAt: ago(1),
    quizzes: [],
  };
  const r = (over: Partial<RiskInput>, days = 14) => enrollmentRisk({ ...base, ...over }, NOW, days);
  check("healthy enrolment → no risk", r({}).length === 0);

  check("inactive: exactly inactiveDays since last activity", same(r({ enrolledAt: ago(40), lastActivityAt: ago(14) }), ["inactive"]));
  check("inactive: 1 ms short of it → fine", r({ enrolledAt: ago(40), lastActivityAt: new Date(ago(14).getTime() + 1) }).length === 0);
  check("inactive: measured from enrolment when nothing happened since", same(r({ enrolledAt: ago(20), lastActivityAt: null, lessonsOpened: 1 }), ["inactive"]));
  check("inactive: the later of enrolment and old activity (re-enrolled)", r({ enrolledAt: ago(5), lastActivityAt: ago(30) }).length === 0);
  check("inactive: honours inactive_days", same(r({ enrolledAt: ago(40), lastActivityAt: ago(6) }, 5), ["inactive"]) && r({ enrolledAt: ago(40), lastActivityAt: ago(6) }, 7).length === 0);

  check("not_started: over 7 days, nothing opened", same(r({ enrolledAt: new Date(ago(7).getTime() - 1), lessonsOpened: 0, lastActivityAt: null }), ["not_started"]));
  check("not_started: exactly 7 days is not yet", r({ enrolledAt: ago(7), lessonsOpened: 0, lastActivityAt: null }).length === 0);
  check("not_started: a lesson opened clears it", r({ enrolledAt: ago(9), lessonsOpened: 1, lastActivityAt: ago(8) }).length === 0);
  check("not_started + inactive together", same(r({ enrolledAt: ago(20), lessonsOpened: 0, lastActivityAt: null }), ["inactive", "not_started"]));

  check("failing_quizzes: 2 fails, no pass", same(r({ quizzes: [{ passed: 0, failed: 2 }] }), ["failing_quizzes"]));
  check("failing_quizzes: a pass clears it", r({ quizzes: [{ passed: 1, failed: 3 }] }).length === 0);
  check("failing_quizzes: one fail is not enough", r({ quizzes: [{ passed: 0, failed: 1 }] }).length === 0);
  check("failing_quizzes: any one quiz is enough", same(r({ quizzes: [{ passed: 1, failed: 0 }, { passed: 0, failed: 2 }] }), ["failing_quizzes"]));

  const allBad: Partial<RiskInput> = { enrolledAt: ago(40), lastActivityAt: null, lessonsOpened: 0, quizzes: [{ passed: 0, failed: 5 }] };
  check("all three reasons in fixed order", same(r(allBad), ["inactive", "not_started", "failing_quizzes"]));
  check("suspended learner → never at risk", r({ ...allBad, learnerStatus: "SUSPENDED" }).length === 0);
  check("finished enrolment → never at risk", r({ ...allBad, completedAt: ago(1) }).length === 0);
  check("draft / archived course → not at risk", r({ ...allBad, courseStatus: "DRAFT" }).length === 0 && r({ ...allBad, courseStatus: "ARCHIVED" }).length === 0);

  check("combine: union, de-duplicated, fixed order", same(combineRisk([["failing_quizzes"], ["not_started", "failing_quizzes"], []]), { atRisk: true, riskReasons: ["not_started", "failing_quizzes"] }));
  check("combine: nothing → not at risk", same(combineRisk([[], []]), { atRisk: false, riskReasons: [] }));

  // riskOfEnrollment: only the course's own quizzes count, and quiz attempts are course activity.
  const quizCourses = new Map([["qa", ["c1"]], ["qb", ["c2"]]]);
  const e = fact({ id: "e1", courseId: "c1", clientId: "x", enrolledAt: ago(30), lessonsOpened: 2, lastLessonActivityAt: ago(20) });
  const failsElsewhere = quizFactsFromAttempts([
    { clientId: "x", quizId: "qb", submittedAt: ago(2), scorePercent: 10, passed: false },
    { clientId: "x", quizId: "qb", submittedAt: ago(1), scorePercent: 10, passed: false },
  ]);
  check("another course's failed quiz does not count", same(riskOfEnrollment(e, "PUBLISHED", failsElsewhere, quizCourses, NOW, 14), ["inactive"]));
  const recentQuiz = quizFactsFromAttempts([{ clientId: "x", quizId: "qa", submittedAt: ago(2), scorePercent: 90, passed: true }]);
  check("a recent attempt at the course's quiz is course activity", riskOfEnrollment(e, "PUBLISHED", recentQuiz, quizCourses, NOW, 14).length === 0);
}

/* ───────────────────────────── rows, sorting, paging ───────────────────────────── */

function rows() {
  const p: Period = { from: ago(30), to: NOW };
  const enrollments = [
    fact({ id: "e1", courseId: "c1", clientId: "a", enrolledAt: ago(20), completedAt: ago(10), progressPercent: 100, lessonsOpened: 3, lessonsCompleted: 3, lastLessonActivityAt: ago(10), watchedSeconds: 60 }),
    fact({ id: "e2", courseId: "c1", clientId: "b", enrolledAt: ago(10), progressPercent: 33, lessonsOpened: 2, lessonsCompleted: 1, lastLessonActivityAt: ago(8), watchedSeconds: 30 }),
    fact({ id: "e3", courseId: "c1", clientId: "c", enrolledAt: ago(9), progressPercent: 0 }),
    fact({ id: "e4", courseId: "c1", clientId: "d", learnerStatus: "SUSPENDED", enrolledAt: ago(40), progressPercent: 0 }),
    fact({ id: "e5", courseId: "c2", clientId: "a", enrolledAt: ago(5), progressPercent: 50, lessonsOpened: 1, lessonsCompleted: 1, lastLessonActivityAt: ago(4) }),
  ];
  const attempts: QuizAttemptRow[] = [
    { clientId: "a", quizId: "q1", submittedAt: ago(12), scorePercent: 40, passed: false },
    { clientId: "a", quizId: "q1", submittedAt: ago(10), scorePercent: 90, passed: true },
    { clientId: "b", quizId: "q1", submittedAt: ago(2), scorePercent: 20, passed: false },
    { clientId: "b", quizId: "q1", submittedAt: ago(1), scorePercent: 30, passed: false },
    { clientId: "z", quizId: "q1", submittedAt: ago(1), scorePercent: 100, passed: true }, // not enrolled on c1
  ];
  const quizCourses = new Map([["q1", ["c1"]]]);
  const stamps = [
    { clientId: "a", courseId: "c1", startedAt: ago(19), completedAt: ago(19), mediaUpdatedAt: null },
    { clientId: "b", courseId: "c1", startedAt: ago(9), completedAt: ago(9), mediaUpdatedAt: null },
    { clientId: "b", courseId: "c1", startedAt: ago(8), completedAt: null, mediaUpdatedAt: ago(8) },
    { clientId: "a", courseId: "c2", startedAt: ago(5), completedAt: ago(4), mediaUpdatedAt: null },
  ];
  const courseRows = buildCourseRows(
    {
      courses: [
        { id: "c1", title: "Analytics 101", status: "PUBLISHED" },
        { id: "c2", title: "basics", status: "PUBLISHED" },
        { id: "c3", title: "Empty", status: "DRAFT" },
      ],
      enrollments,
      quizFacts: quizFactsFromAttempts(attempts),
      quizCourses,
      lessonStamps: stamps,
      quizSubmits: attempts,
    },
    p
  );
  const c1 = courseRows.find((r) => r.courseId === "c1") as CourseRow;
  check("course: enrolments and new in period", c1.enrollments === 4 && c1.newEnrollments === 3, c1);
  check("course: completions and rate", c1.completions === 1 && c1.completionsInPeriod === 1 && c1.completionRate === 25, c1);
  check("course: avg progress", c1.avgProgress === 33.3, c1);
  check("course: median days to complete", c1.medianDaysToComplete === 10, c1);
  check("course: quiz figures leave out learners not enrolled", c1.avgQuizScore === 45 && c1.quizPassRate === 25, c1);
  check("course: active learners in period", c1.activeLearners === 2, c1);
  check("course: last activity = latest of lessons and quizzes", c1.lastActivityAt === ago(1).toISOString(), c1);
  const c3 = courseRows.find((r) => r.courseId === "c3") as CourseRow;
  check("course without enrolments → zero counts, null rates", c3.enrollments === 0 && c3.completionRate === null && c3.avgProgress === null && c3.avgQuizScore === null && c3.lastActivityAt === null, c3);

  const byTitle = sortCourseRows(courseRows, "title", "asc").map((r) => r.courseId);
  check("course sort by title, case-insensitive", same(byTitle, ["c1", "c2", "c3"]), byTitle);
  const byRate = sortCourseRows(courseRows, "completionRate", "desc").map((r) => r.courseId);
  check("course sort desc: nulls last", byRate[byRate.length - 1] === "c3", byRate);
  const byRateAsc = sortCourseRows(courseRows, "completionRate", "asc").map((r) => r.courseId);
  check("course sort asc: nulls still last", byRateAsc[byRateAsc.length - 1] === "c3", byRateAsc);

  const learners = [
    learner("a", { firstName: "Ada", lastName: "Okafor", lastLoginAt: ago(15) }),
    learner("b", { firstName: "Bola", lastName: "Ade" }),
    learner("c", { firstName: "Chi", lastName: "eze" }),
    learner("d", { firstName: "Dan", lastName: "Musa", status: "SUSPENDED" }),
    learner("e", { firstName: "Eve", lastName: null, email: "zed@example.com", lastLoginAt: ago(40) }),
  ];
  const input = {
    learners,
    enrollments,
    courseStatus: new Map([["c1", "PUBLISHED"], ["c2", "PUBLISHED"]]),
    quizFacts: quizFactsFromAttempts(attempts),
    quizCourses,
    certificates: [{ clientId: "a", courseId: "c1", count: 1 }, { clientId: "a", courseId: null, count: 1 }],
    otherLastSeen: new Map([["e", ago(3)]]),
    periodEvents: [...stampEvents(stamps), ...attempts.map((x) => ({ clientId: x.clientId, at: x.submittedAt })), { clientId: "e", at: ago(3) }],
    lessonStamps: stamps,
  };
  const all = buildLearnerRows(input, p, NOW, 14);
  const row = (id: string) => all.find((r) => r.learnerId === id) as LearnerRow;
  check("learners: everyone listed without course_id", all.length === 5);
  check("learner a: enrolments, completion, progress, lessons", row("a").enrollments === 2 && row("a").completedCourses === 1 && row("a").avgProgress === 75 && row("a").lessonsCompleted === 4, row("a"));
  check("learner a: quiz figures and certificates", row("a").avgQuizScore === 65 && row("a").quizPassRate === 50 && row("a").certificates === 2, row("a"));
  check("learner a: last active = latest lesson (c2, 4 days ago)", row("a").lastActiveAt === ago(4).toISOString(), row("a"));
  check("learner a: lessons completed in period", row("a").lessonsCompletedInPeriod === 2, row("a"));
  check("learner b: failing_quizzes", row("b").atRisk && same(row("b").riskReasons, ["failing_quizzes"]), row("b"));
  check("learner c: not_started", row("c").atRisk && same(row("c").riskReasons, ["not_started"]) && row("c").lastActiveAt === null && !row("c").activeInPeriod, row("c"));
  check("learner d: suspended → not at risk", !row("d").atRisk && row("d").riskReasons.length === 0, row("d"));
  check("learner e: no enrolments → null averages, last seen from other signals", row("e").enrollments === 0 && row("e").avgProgress === null && row("e").lastActiveAt === ago(3).toISOString() && row("e").activeInPeriod, row("e"));

  const inactive5 = buildLearnerRows(input, p, NOW, 5);
  check("inactive_days 5: c also inactive", same(inactive5.find((r) => r.learnerId === "c")?.riskReasons, ["inactive", "not_started"]));

  const risky = buildLearnerRows({ ...input, atRiskOnly: true }, p, NOW, 14).map((r) => r.learnerId).sort();
  check("at_risk filter", same(risky, ["b", "c"]), risky);

  const onC2 = buildLearnerRows({ ...input, courseId: "c2" }, p, NOW, 14);
  check("course_id: only that course's learners", onC2.length === 1 && onC2[0].learnerId === "a");
  check("course_id: figures narrowed to the course", onC2[0].enrollments === 1 && onC2[0].avgProgress === 50 && onC2[0].completedCourses === 0 && onC2[0].avgQuizScore === null && onC2[0].certificates === 0 && onC2[0].lessonsCompletedInPeriod === 1, onC2[0]);
  check("course_id: last active stays learner-wide", onC2[0].lastActiveAt === ago(4).toISOString());

  const byName = sortLearnerRows(all, "name", "asc").map((r) => r.learnerId);
  check("learner sort by name: last name, case-insensitive; no last name sorts by first name", same(byName, ["b", "e", "c", "d", "a"]), byName);
  const byLast = sortLearnerRows(all, "lastActiveAt", "desc").map((r) => r.learnerId);
  check("learner sort by last active desc, never-active last", same(byLast, ["b", "e", "a", "c", "d"]), byLast);
  const byLastAsc = sortLearnerRows(all, "lastActiveAt", "asc").map((r) => r.learnerId);
  check("learner sort asc keeps nulls last, ties by id", same(byLastAsc, ["a", "e", "b", "c", "d"]), byLastAsc);

  const p1 = offsetPage(byName, undefined, 2);
  check("page 1", same(p1.data, ["b", "e"]) && same(p1.meta, { nextCursor: "2", hasMore: true, limit: 2 }), p1);
  const p3 = offsetPage(byName, "4", 2);
  check("last page", same(p3.data, ["a"]) && same(p3.meta, { nextCursor: null, hasMore: false, limit: 2 }), p3);
  const exact = offsetPage(byName, "3", 2);
  check("page ending exactly at the end has no next", exact.data.length === 2 && exact.meta.hasMore === false && exact.meta.nextCursor === null, exact);
  check("cursor past the end → empty", offsetPage(byName, "50", 2).data.length === 0);
}

/* ───────────────────────────── overview, course, learner ───────────────────────────── */

function computed() {
  const p: Period = { from: ago(30), to: NOW };
  const o = computeOverview({
    period: p,
    learners: [
      { id: "a", status: "ACTIVE", managedExternally: true, createdAt: ago(10) },
      { id: "b", status: "ACTIVE", managedExternally: false, createdAt: ago(100) },
      { id: "c", status: "SUSPENDED", managedExternally: false, createdAt: ago(5) },
    ],
    enrollments: [
      { courseId: "c1", enrolledAt: ago(20), completedAt: ago(10), progressPercent: 100 },
      { courseId: "c1", enrolledAt: ago(60), completedAt: ago(45), progressPercent: 100 },
      { courseId: "c2", enrolledAt: ago(3), completedAt: null, progressPercent: 10 },
    ],
    publishedCourses: 4,
    quizAttempts: [
      { submittedAt: ago(2), scorePercent: 80, passed: true },
      { submittedAt: ago(3), scorePercent: null, passed: null },
      { submittedAt: ago(40), scorePercent: 10, passed: false },
    ],
    examAttempts: [
      { submittedAt: ago(1), scorePercent: 72.25, passed: true, graded: true },
      { submittedAt: ago(1), scorePercent: 40, passed: false, graded: false },
    ],
    certificatesIssuedAt: [ago(10), ago(31)],
    activity: [
      { clientId: "a", at: ago(1) },
      { clientId: "b", at: ago(45) },
      { clientId: "outsider", at: ago(1) },
    ],
  });
  check("overview learners", same(o.learners, { total: 3, active: 2, suspended: 1, managedExternally: 1, newInPeriod: 2, activeInPeriod: 1 }), o.learners);
  check("overview enrolments", same(o.enrollments, { total: 3, newInPeriod: 2, completed: 2, completedInPeriod: 1, completionRate: 66.7, avgProgress: 70 }), o.enrollments);
  check("overview courses", same(o.courses, { published: 4, withEnrollments: 2 }));
  check("overview quizzes: period only, ungraded attempt counted but not scored", same(o.quizzes, { attemptsInPeriod: 2, avgScore: 80, passRate: 100 }), o.quizzes);
  check("overview exams: graded only", same(o.exams, { gradedAttemptsInPeriod: 1, avgScore: 72.3, passRate: 100 }), o.exams);
  check("overview certificates", o.certificates.issuedInPeriod === 1);
  check("overview weekly covers the period", o.weekly.length === weekStarts(p).length && o.weekly[0].weekStart === isoDay(mondayUTC(p.from)));
  check("overview weekly sums match period figures", o.weekly.reduce((n, w) => n + w.enrollments, 0) === 2 && o.weekly.reduce((n, w) => n + w.completions, 0) === 1);
  check("overview: events of learners outside the scope are ignored", o.weekly.reduce((n, w) => n + w.activeLearners, 0) === 1);

  const empty = computeOverview({ period: p, learners: [], enrollments: [], publishedCourses: 0, quizAttempts: [], examAttempts: [], certificatesIssuedAt: [], activity: [] });
  check("empty academy → zeros and nulls", empty.enrollments.completionRate === null && empty.enrollments.avgProgress === null && empty.quizzes.avgScore === null && empty.exams.passRate === null);

  const lessons = [
    { id: "l3", title: "Quiz", sortOrder: 2, contentType: "QUIZ", module: "Part 2" },
    { id: "l2b", title: "Video", sortOrder: 1, contentType: "VIDEO_URL", module: "Part 1" },
    { id: "l2a", title: "Reading", sortOrder: 1, contentType: "TEXT", module: null },
    { id: "l1", title: "Intro", sortOrder: 0, contentType: "HTML", module: "Part 1" },
  ];
  const counts = new Map([
    ["l1", { started: 4, completed: 4 }],
    ["l2a", { started: 3, completed: 3 }],
    ["l2b", { started: 3, completed: 1 }],
  ]);
  const funnel = lessonFunnel(lessons, counts, new Map([["l2b", [{ watchedSeconds: 60, durationSeconds: 60 }, { watchedSeconds: 90, durationSeconds: 60 }, { watchedSeconds: 15, durationSeconds: 60 }]]]), 5);
  check("funnel order: sortOrder then id", same(funnel.map((l) => l.lessonId), ["l1", "l2a", "l2b", "l3"]) && same(funnel.map((l) => l.position), [1, 2, 3, 4]));
  check("funnel completion rate vs enrolments", same(funnel.map((l) => l.completionRate), [80, 60, 20, 0]));
  check("funnel drop-off", same(funnel.map((l) => l.dropOffFromPrevious), [null, 1, 2, 1]));
  check("funnel: lesson nobody opened → zeros", funnel[3].started === 0 && funnel[3].completed === 0);
  check("funnel: video watch % capped per viewer", funnel[2].avgVideoWatchPercent === 75 && funnel[0].avgVideoWatchPercent === null, funnel[2]);
  check("watch %: zero duration ignored", watchPercent([{ watchedSeconds: 10, durationSeconds: 0 }]) === null);
  check("funnel with no enrolments → null rates", lessonFunnel(lessons, counts, new Map(), 0).every((l) => l.completionRate === null));

  const detail = computeCourseDetail({
    course: { id: "c1", title: "Analytics 101", status: "PUBLISHED" },
    period: p,
    now: NOW,
    inactiveDays: 14,
    lessons,
    lessonCounts: counts,
    watch: new Map(),
    enrollments: [
      fact({ id: "e1", courseId: "c1", clientId: "a", enrolledAt: ago(20), completedAt: ago(10), progressPercent: 100, lessonsOpened: 4 }),
      fact({ id: "e2", courseId: "c1", clientId: "b", enrolledAt: ago(10), progressPercent: 30, lessonsOpened: 2, lastLessonActivityAt: ago(8) }),
      fact({ id: "e3", courseId: "c1", clientId: "c", enrolledAt: ago(9) }),
      fact({ id: "e4", courseId: "c1", clientId: "d", learnerStatus: "SUSPENDED", enrolledAt: ago(40) }),
    ],
    quizzes: [{ id: "q1", title: "Checkpoint" }],
    quizAttempts: [
      { clientId: "a", quizId: "q1", submittedAt: ago(12), scorePercent: 40, passed: false },
      { clientId: "a", quizId: "q1", submittedAt: ago(10), scorePercent: 90, passed: true },
      { clientId: "b", quizId: "q1", submittedAt: ago(2), scorePercent: 20, passed: false },
      { clientId: "b", quizId: "q1", submittedAt: ago(1), scorePercent: 30, passed: false },
      { clientId: "b", quizId: "other", submittedAt: ago(1), scorePercent: 0, passed: false },
    ],
    lessonStamps: [{ clientId: "b", courseId: "c1", startedAt: ago(8), completedAt: null, mediaUpdatedAt: null }],
  });
  check("course detail: at-risk learners (b failing, c not started, d suspended)", detail.atRiskLearners === 2, detail.atRiskLearners);
  check(
    "course detail: quiz breakdown",
    same(detail.quizzes, [{ quizId: "q1", title: "Checkpoint", attempts: 4, learners: 2, avgScore: 45, passRate: 25, avgAttemptsToPass: 2 }]),
    detail.quizzes
  );
  check("course detail: summary uses the course's quizzes only", detail.summary.avgQuizScore === 45 && detail.summary.lastActivityAt === ago(1).toISOString(), detail.summary);
  check("course detail: progress distribution", same(detail.progressDistribution.map((b) => b.count), [2, 0, 1, 0, 0, 1]), detail.progressDistribution);
  check("course detail: weekly active learners", detail.weekly.reduce((n, w) => n + w.activeLearners, 0) >= 2);

  const ld = computeLearnerDetail({
    learner: learner("a", { firstName: "Ada", lastLoginAt: ago(20) }),
    now: NOW,
    inactiveDays: 14,
    courses: [
      { course: { id: "c1", title: "Analytics 101", status: "PUBLISHED" }, enrollment: fact({ id: "e1", courseId: "c1", clientId: "a", enrolledAt: ago(20), completedAt: ago(10), progressPercent: 100, lessonsCompleted: 3, lessonsOpened: 3, lastLessonActivityAt: ago(10), watchedSeconds: 60 }), lessonsTotal: 3 },
      { course: { id: "c2", title: "Next", status: "PUBLISHED" }, enrollment: fact({ id: "e5", courseId: "c2", clientId: "a", enrolledAt: ago(25), lessonsOpened: 1, lastLessonActivityAt: ago(24) }), lessonsTotal: 5 },
    ],
    quizAttempts: [
      { clientId: "a", quizId: "q1", submittedAt: ago(12), scorePercent: 40, passed: false },
      { clientId: "a", quizId: "q1", submittedAt: ago(10), scorePercent: 90, passed: true },
    ],
    quizCourses: new Map([["q1", ["c1"]]]),
    examAttempts: [
      { examId: "x1", title: "Mock", submittedAt: ago(3), scorePercent: 55.55, passed: true, graded: true },
      { examId: "x1", title: "Mock", submittedAt: ago(5), scorePercent: 30, passed: false, graded: true },
      { examId: "x2", title: "Final", submittedAt: ago(2), scorePercent: null, passed: null, graded: false },
    ],
    submissions: [
      { submittedAt: ago(6), gradePercent: 80 },
      { submittedAt: ago(7), gradePercent: 65 },
      { submittedAt: ago(1), gradePercent: null },
    ],
    certificates: [{ serial: "S-1", name: "Cert", courseId: "c1", issuedAt: ago(10) }],
    libraryWatchedSeconds: 120,
    otherActivity: [null, ago(9)],
  });
  check("learner detail: courses newest enrolment first", same(ld.courses.map((c) => c.courseId), ["c1", "c2"]));
  check("learner detail: completed course figures", ld.courses[0].daysToComplete === 10 && ld.courses[0].lessonsTotal === 3 && ld.courses[0].avgQuizScore === 65 && !ld.courses[0].atRisk, ld.courses[0]);
  check("learner detail: stale course is inactive", same(ld.courses[1].riskReasons, ["inactive"]) && ld.atRisk && same(ld.riskReasons, ["inactive"]), ld.courses[1]);
  check("learner detail: quizzes", same(ld.quizzes, { attempts: 2, avgScore: 65, passRate: 50, quizzesPassed: 1 }), ld.quizzes);
  check("learner detail: exams graded only, best score, passed", same(ld.exams, [{ examId: "x1", title: "Mock", attempts: 2, bestScore: 55.6, passed: true }]), ld.exams);
  check("learner detail: assignments", same(ld.assignments, { submitted: 3, graded: 2, avgGradePercent: 72.5 }), ld.assignments);
  check("learner detail: video seconds = lesson videos + library", ld.videoWatchedSeconds === 180);
  check("learner detail: last active includes submissions", ld.lastActiveAt === ago(1).toISOString(), ld.lastActiveAt);
}

/* ───────────────────────────── query schemas ───────────────────────────── */

function schemas() {
  check("overview query: empty is fine", AnalyticsOverviewQuery.safeParse({}).success);
  check("overview query: from after to → 400", !AnalyticsOverviewQuery.safeParse({ from: "2026-12-10", to: "2026-12-01" }).success);
  check("overview query: over 366 days → 400", !AnalyticsOverviewQuery.safeParse({ from: "2025-01-01", to: "2026-06-01" }).success);
  check("overview query: garbage date → 400", !AnalyticsOverviewQuery.safeParse({ from: "yesterday" }).success);
  const l = LearnerAnalyticsListQuery.safeParse({ at_risk: "false", limit: "10", inactive_days: "30", cursor: "20" });
  check("learner list query: strings coerced", l.success && l.data.at_risk === false && l.data.limit === 10 && l.data.inactive_days === 30 && l.data.sort === "lastActiveAt" && l.data.order === "desc", l);
  check("learner list query: at_risk=true", LearnerAnalyticsListQuery.safeParse({ at_risk: "true" }).data?.at_risk === true);
  check("learner list query: bad cursor → 400", !LearnerAnalyticsListQuery.safeParse({ cursor: "abc" }).success);
  check("learner list query: limit over 100 → 400", !LearnerAnalyticsListQuery.safeParse({ limit: "101" }).success);
  check("learner list query: unknown sort → 400", !LearnerAnalyticsListQuery.safeParse({ sort: "score" }).success);
  check("course list query: defaults", same(CourseAnalyticsListQuery.parse({}), { sort: "enrollments", order: "desc", limit: 25 }), CourseAnalyticsListQuery.parse({}));
  check("learner query: inactive_days bounds", !LearnerAnalyticsQuery.safeParse({ inactive_days: "0" }).success && !LearnerAnalyticsQuery.safeParse({ inactive_days: "366" }).success && LearnerAnalyticsQuery.parse({}).inactive_days === 14);
}

/* ───────────────────────────── database (--db) ───────────────────────────── */

function reachable(url: string, ms: number): Promise<string | null> {
  return import("node:net").then(
    ({ connect }) =>
      new Promise<string | null>((resolve) => {
        let host: string;
        let port: number;
        try {
          const u = new URL(url);
          host = u.hostname;
          port = Number(u.port || 5432);
        } catch {
          resolve("DATABASE_URL is not a URL");
          return;
        }
        const sock = connect({ host, port });
        const done = (why: string | null) => {
          sock.destroy();
          resolve(why);
        };
        sock.setTimeout(ms, () => done(`no answer from ${host}:${port} within ${ms} ms`));
        sock.once("connect", () => done(null));
        sock.once("error", (e) => done(e.message));
      })
  );
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

async function dbChecks() {
  console.log("database (throwaway academy)");
  const { config } = await import("dotenv");
  config();
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.log("  SKIP database checks: DATABASE_URL is not set.");
    return;
  }
  const why = await reachable(url, 3000);
  if (why) {
    console.log(`  SKIP database checks: cannot reach the database (${why}).`);
    return;
  }
  const { rawPrisma } = await import("../lib/db/raw-client");
  try {
    await withTimeout(rawPrisma.tenant.findFirst({ select: { id: true } }), 8000, "first query");
  } catch (err) {
    console.log(`  SKIP database checks: the database did not answer (${err instanceof Error ? err.message : String(err)}).`);
    return;
  }

  const { randomBytes } = await import("node:crypto");
  const { runWithContext } = await import("../lib/db/tenant-context");
  const load = await import("../lib/analytics/load");
  const { DomainError } = await import("../lib/api/errors");
  const { newApiKey } = await import("../lib/api/v1/keys");
  const { env } = await import("../lib/env");
  const overviewRoute = await import("../app/api/v1/analytics/overview/route");
  const learnersRoute = await import("../app/api/v1/analytics/learners/route");
  const courseRoute = await import("../app/api/v1/analytics/courses/[id]/route");

  const tag = randomBytes(4).toString("hex");
  const now = new Date();
  const dago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const t = await rawPrisma.tenant.create({ data: { slug: `zz-analytics-${tag}`, name: "Analytics verify (temporary)" } });
  const inT = <T,>(fn: () => Promise<T>) => runWithContext({ mode: "tenant-admin", tenantId: t.id }, fn) as Promise<T>;
  try {
    const tenantId = t.id;
    const quiz = await rawPrisma.quiz.create({ data: { tenantId, title: "Checkpoint", passingScore: 70 } });
    const course = await rawPrisma.course.create({ data: { tenantId, title: "Analytics 101", slug: `analytics-${tag}`, status: "PUBLISHED", publishedAt: dago(60) } });
    await rawPrisma.course.create({ data: { tenantId, title: "Draft course", slug: `draft-${tag}`, status: "DRAFT" } });
    const l1 = await rawPrisma.lesson.create({ data: { tenantId, courseId: course.id, title: "Intro", sortOrder: 0, contentType: "TEXT", contentJson: { body: "Hello" } } });
    const l2 = await rawPrisma.lesson.create({ data: { tenantId, courseId: course.id, title: "Video", sortOrder: 1, contentType: "VIDEO_URL", contentJson: { url: "https://example.com/v.mp4" } } });
    const l3 = await rawPrisma.lesson.create({ data: { tenantId, courseId: course.id, title: "Quiz", sortOrder: 2, contentType: "QUIZ", contentJson: { quizId: quiz.id } } });

    const mk = (first: string, last: string, status: "ACTIVE" | "SUSPENDED" = "ACTIVE") =>
      rawPrisma.client.create({ data: { tenantId, email: `${first.toLowerCase()}-${tag}@example.com`, firstName: first, lastName: last, status } });
    const a = await mk("Ada", "Okafor");
    const b = await mk("Bola", "Ade");
    const c = await mk("Chi", "Eze");
    const d = await mk("Dan", "Musa", "SUSPENDED");

    const enrol = (clientId: string, enrolledAt: Date, progressPercent: number, completedAt: Date | null = null) =>
      rawPrisma.enrollment.create({ data: { tenantId, courseId: course.id, clientId, enrolledAt, progressPercent, completedAt } });
    const ea = await enrol(a.id, dago(20), 100, dago(10));
    const eb = await enrol(b.id, dago(10), 33);
    await enrol(c.id, dago(9), 0);
    await enrol(d.id, dago(40), 0);

    await rawPrisma.lessonProgress.createMany({
      data: [
        { tenantId, enrollmentId: ea.id, lessonId: l1.id, startedAt: dago(19), completedAt: dago(19) },
        { tenantId, enrollmentId: ea.id, lessonId: l2.id, startedAt: dago(18), completedAt: dago(15), watchedSeconds: 60, mediaDurationSeconds: 60, mediaUpdatedAt: dago(15) },
        { tenantId, enrollmentId: ea.id, lessonId: l3.id, startedAt: dago(12), completedAt: dago(10) },
        { tenantId, enrollmentId: eb.id, lessonId: l1.id, startedAt: dago(9), completedAt: dago(9) },
        { tenantId, enrollmentId: eb.id, lessonId: l2.id, startedAt: dago(8), watchedSeconds: 30, mediaDurationSeconds: 60, mediaUpdatedAt: dago(8) },
      ],
    });
    const attempt = (clientId: string, submittedAt: Date, scorePercent: number, passed: boolean) =>
      rawPrisma.quizAttempt.create({ data: { tenantId, quizId: quiz.id, clientId, startedAt: new Date(submittedAt.getTime() - 60_000), submittedAt, scorePercent, passed, gradingStatus: "GRADED", gradedAt: submittedAt } });
    await attempt(a.id, dago(12), 40, false);
    await attempt(a.id, dago(10), 90, true);
    await attempt(b.id, dago(2), 20, false);
    await attempt(b.id, dago(1), 30, false);

    const group = await rawPrisma.clientGroup.create({ data: { tenantId, name: `Cohort ${tag}` } });
    await rawPrisma.clientGroupMembership.createMany({ data: [{ tenantId, groupId: group.id, clientId: a.id }, { tenantId, groupId: group.id, clientId: b.id }] });
    const cert = await rawPrisma.certificate.create({ data: { tenantId, name: "Analytics 101 certificate", courseId: course.id } });
    await rawPrisma.certificateAward.create({ data: { tenantId, certificateId: cert.id, clientId: a.id, courseId: course.id, serial: `ZZ-${tag}`, issuedAt: dago(10) } });

    // ── loaders ──
    const at = new Date();
    const ov = await inT(() => load.loadOverview(tenantId, {}, at));
    check("db overview: learners", same(ov.learners, { total: 4, active: 3, suspended: 1, managedExternally: 0, newInPeriod: 4, activeInPeriod: 2 }), ov.learners);
    check("db overview: enrolments", same(ov.enrollments, { total: 4, newInPeriod: 3, completed: 1, completedInPeriod: 1, completionRate: 25, avgProgress: 33.3 }), ov.enrollments);
    check("db overview: courses", same(ov.courses, { published: 1, withEnrollments: 1 }), ov.courses);
    check("db overview: quizzes", same(ov.quizzes, { attemptsInPeriod: 4, avgScore: 45, passRate: 25 }), ov.quizzes);
    check("db overview: no exams", same(ov.exams, { gradedAttemptsInPeriod: 0, avgScore: null, passRate: null }), ov.exams);
    check("db overview: certificates", ov.certificates.issuedInPeriod === 1);
    check("db overview: weekly sums", ov.weekly.reduce((n, w) => n + w.enrollments, 0) === 3 && ov.weekly.reduce((n, w) => n + w.completions, 0) === 1, ov.weekly);
    const ovG = await inT(() => load.loadOverview(tenantId, { group_id: group.id }, at));
    check("db overview by group", ovG.learners.total === 2 && ovG.enrollments.total === 2 && ovG.enrollments.completionRate === 50 && ovG.quizzes.attemptsInPeriod === 4, ovG);
    let groupMissing = false;
    try {
      await inT(() => load.loadOverview(tenantId, { group_id: "nope" }, at));
    } catch (e) {
      groupMissing = e instanceof DomainError && e.status === 404;
    }
    check("db overview: unknown group → 404", groupMissing);

    const list = await inT(() => load.loadCourseList(tenantId, CourseAnalyticsListQuery.parse({}), at));
    const row = list.data.find((r) => r.courseId === course.id);
    check("db course list: both courses, busiest first", list.data.length === 2 && list.data[0].courseId === course.id && !list.meta.hasMore, list);
    check(
      "db course row",
      !!row && row.enrollments === 4 && row.newEnrollments === 3 && row.activeLearners === 2 && row.completions === 1 && row.completionRate === 25 && row.avgProgress === 33.3 && row.medianDaysToComplete === 10 && row.avgQuizScore === 45 && row.quizPassRate === 25 && row.lastActivityAt !== null,
      row
    );
    const published = await inT(() => load.loadCourseList(tenantId, CourseAnalyticsListQuery.parse({ status: "PUBLISHED" }), at));
    check("db course list: status filter", published.data.length === 1);

    const cd = await inT(() => load.loadCourseDetail(tenantId, course.id, CourseAnalyticsQuery.parse({}), at));
    check("db course detail: summary matches the list row", same(cd.summary, row), cd.summary);
    check(
      "db course detail: lesson funnel",
      same(
        cd.lessons.map((l) => [l.lessonId, l.position, l.started, l.completed, l.completionRate, l.dropOffFromPrevious, l.avgVideoWatchPercent]),
        [
          [l1.id, 1, 2, 2, 50, null, null],
          [l2.id, 2, 2, 1, 25, 1, 75],
          [l3.id, 3, 1, 1, 25, 0, null],
        ]
      ),
      cd.lessons
    );
    check("db course detail: progress distribution", same(cd.progressDistribution.map((x) => x.count), [2, 0, 1, 0, 0, 1]), cd.progressDistribution);
    check("db course detail: quiz", same(cd.quizzes, [{ quizId: quiz.id, title: "Checkpoint", attempts: 4, learners: 2, avgScore: 45, passRate: 25, avgAttemptsToPass: 2 }]), cd.quizzes);
    check("db course detail: at-risk learners (b failing, c not started)", cd.atRiskLearners === 2, cd.atRiskLearners);
    const cdG = await inT(() => load.loadCourseDetail(tenantId, course.id, CourseAnalyticsQuery.parse({ group_id: group.id }), at));
    check("db course detail by group", cdG.summary.enrollments === 2 && cdG.summary.completionRate === 50 && cdG.atRiskLearners === 1, cdG.summary);

    const risky = await inT(() => load.loadLearnerList(tenantId, LearnerAnalyticsListQuery.parse({ at_risk: "true", sort: "name", order: "asc" }), at));
    check(
      "db learner list: at risk",
      same(risky.data.map((r) => [r.learnerId, r.riskReasons]), [[b.id, ["failing_quizzes"]], [c.id, ["not_started"]]]),
      risky.data
    );
    const strict = await inT(() => load.loadLearnerList(tenantId, LearnerAnalyticsListQuery.parse({ at_risk: "true", inactive_days: "5", sort: "name", order: "asc" }), at));
    check("db learner list: inactive_days 5", same(strict.data.find((r) => r.learnerId === c.id)?.riskReasons, ["inactive", "not_started"]), strict.data);
    const page1 = await inT(() => load.loadLearnerList(tenantId, LearnerAnalyticsListQuery.parse({ sort: "name", order: "asc", limit: "1" }), at));
    const page2 = await inT(() => load.loadLearnerList(tenantId, LearnerAnalyticsListQuery.parse({ sort: "name", order: "asc", limit: "1", cursor: page1.meta.nextCursor ?? "" }), at));
    check("db learner list: paging by name", page1.data[0]?.learnerId === b.id && page1.meta.hasMore && page2.data[0]?.learnerId === c.id, [page1, page2]);
    const all = await inT(() => load.loadLearnerList(tenantId, LearnerAnalyticsListQuery.parse({ limit: "100" }), at));
    const ra = all.data.find((r) => r.learnerId === a.id);
    check(
      "db learner row (a)",
      !!ra && ra.enrollments === 1 && ra.completedCourses === 1 && ra.avgProgress === 100 && ra.lessonsCompleted === 3 && ra.lessonsCompletedInPeriod === 3 && ra.avgQuizScore === 65 && ra.quizPassRate === 50 && ra.certificates === 1 && ra.lastActiveAt === dago(10).toISOString() && ra.activeInPeriod && !ra.atRisk,
      ra
    );
    check("db learner list: suspended learner listed, not at risk", all.data.some((r) => r.learnerId === d.id && !r.atRisk) && all.data.length === 4);
    const grouped = await inT(() => load.loadLearnerList(tenantId, LearnerAnalyticsListQuery.parse({ group_id: group.id, course_id: course.id }), at));
    check("db learner list: group + course", same(grouped.data.map((r) => r.learnerId).sort(), [a.id, b.id].sort()), grouped.data);

    const la = await inT(() => load.loadLearnerDetail(tenantId, a.id, LearnerAnalyticsQuery.parse({}), at));
    check("db learner detail (a): course", la.courses.length === 1 && la.courses[0].lessonsTotal === 3 && la.courses[0].lessonsCompleted === 3 && la.courses[0].daysToComplete === 10 && la.courses[0].progressPercent === 100, la.courses);
    check("db learner detail (a): quizzes", same(la.quizzes, { attempts: 2, avgScore: 65, passRate: 50, quizzesPassed: 1 }), la.quizzes);
    check("db learner detail (a): certificate and video", la.certificates.length === 1 && la.certificates[0].serial === `ZZ-${tag}` && la.videoWatchedSeconds === 60 && !la.atRisk, la);
    const lb = await inT(() => load.loadLearnerDetail(tenantId, b.id, LearnerAnalyticsQuery.parse({}), at));
    check("db learner detail (b): failing quizzes", lb.atRisk && same(lb.riskReasons, ["failing_quizzes"]) && lb.videoWatchedSeconds === 30, lb);
    let learnerMissing = false;
    try {
      await inT(() => load.loadLearnerDetail(tenantId, "nope", LearnerAnalyticsQuery.parse({}), at));
    } catch (e) {
      learnerMissing = e instanceof DomainError && e.status === 404;
    }
    check("db learner detail: unknown learner → 404", learnerMissing);

    // ── through the real routes, with API keys ──
    const host = `zz-analytics-${tag}.${env.APP_DOMAIN.split(":")[0]}`;
    const good = newApiKey();
    await rawPrisma.apiKey.create({ data: { tenantId, name: "analytics verify", prefix: good.prefix, keyHash: good.hash, scopes: ["analytics:read"] } });
    const other = newApiKey();
    await rawPrisma.apiKey.create({ data: { tenantId, name: "no analytics", prefix: other.prefix, keyHash: other.hash, scopes: ["learners:read"] } });
    const req = (path: string, key: string) => new Request(`https://${host}/api/v1${path}`, { headers: { host, authorization: `Bearer ${key}` } });
    const params = <T,>(p: T) => ({ params: Promise.resolve(p) });

    const r1 = await overviewRoute.GET(req("/analytics/overview", good.key), params({}));
    const j1 = await r1.json();
    check("route: overview 200 with the envelope", r1.status === 200 && j1.error === null && j1.data?.learners?.total === 4, j1);
    const r2 = await overviewRoute.GET(req("/analytics/overview", other.key), params({}));
    check("route: key without analytics:read → 403", r2.status === 403 && (await r2.json()).error?.code === "insufficient_scope");
    const r3 = await overviewRoute.GET(req("/analytics/overview?from=2026-12-10&to=2026-12-01", good.key), params({}));
    check("route: from after to → 400 validation_error", r3.status === 400 && (await r3.json()).error?.code === "validation_error");
    const r4 = await learnersRoute.GET(req("/analytics/learners?at_risk=true&limit=1&sort=name&order=asc", good.key), params({}));
    const j4 = await r4.json();
    check("route: learner list pages with an offset cursor", r4.status === 200 && j4.data?.length === 1 && j4.meta?.nextCursor === "1" && j4.meta?.hasMore === true && j4.meta?.limit === 1, j4);
    const r5 = await courseRoute.GET(req(`/analytics/courses/nope`, good.key), params({ id: "nope" }));
    check("route: unknown course → 404", r5.status === 404 && (await r5.json()).error?.code === "not_found");
  } finally {
    await rawPrisma.activityLog.deleteMany({ where: { tenantId: t.id } });
    await rawPrisma.tenant.deleteMany({ where: { id: t.id } });
    check("throwaway academy deleted", (await rawPrisma.tenant.count({ where: { id: t.id } })) === 0);
  }
}

async function main() {
  numbers();
  progress();
  periods();
  quizzes();
  risk();
  rows();
  computed();
  schemas();
  console.log(`pure: ${passes} passed, ${failures} failed`);
  if (process.argv.includes("--db")) await dbChecks();
  console.log(failures ? `\n${failures} check(s) FAILED` : `\nAll analytics checks passed (${passes}).`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
