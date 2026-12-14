import type { z } from "zod";
import type { Operation } from "./operations";
import * as A from "./analytics-schemas";

/**
 * Developer API operations for performance analytics: learner, course and
 * cohort figures for the key's academy. Read-only and computed on request.
 * Merged into OPERATIONS by ./operations.ts, so each entry is also an OpenAPI
 * path and an MCP tool.
 */

const PERIOD =
  "Snapshot figures describe the state now; figures named …InPeriod (and newEnrollments, activeLearners, weekly) count only events inside from–to (default: the last 30 days, at most 366). group_id narrows everything to one cohort.";
const TIME = "Time spent: only video watch time is tracked (no general time on page).";
const RISK =
  "At risk = an unfinished enrolment of an ACTIVE learner on a PUBLISHED course that is inactive (no lesson progress or quiz attempts for inactive_days), not_started (enrolled over 7 days, no lesson opened) or failing_quizzes (2+ failed attempts at one quiz, no pass).";
const CURSOR = "Sorted by a computed figure; page with meta.nextCursor (opaque) and keep the same filters and sort.";

export const ANALYTICS_OPERATIONS: Operation[] = [
  {
    name: "get_analytics_overview",
    method: "get",
    path: "/analytics/overview",
    tag: "Analytics",
    summary: "Academy performance overview",
    scope: "analytics:read",
    query: A.AnalyticsOverviewQuery,
    response: A.AnalyticsOverview,
    description: `Learners, enrolments, completion, quiz and exam results, certificates and a weekly series (Monday UTC). Active learner = any lesson progress, library video, quiz / assignment / exam submission or sign-in in the period. ${PERIOD}`,
  },
  {
    name: "list_course_analytics",
    method: "get",
    path: "/analytics/courses",
    tag: "Analytics",
    summary: "Per-course performance",
    scope: "analytics:read",
    query: A.CourseAnalyticsListQuery,
    response: A.CourseAnalyticsRow,
    list: true,
    description: `One row per course: enrolments, completion rate, average progress, median days to complete, quiz results and last activity. ${PERIOD} ${CURSOR}`,
  },
  {
    name: "get_course_analytics",
    method: "get",
    path: "/analytics/courses/{id}",
    tag: "Analytics",
    summary: "One course's performance, lesson by lesson",
    scope: "analytics:read",
    query: A.CourseAnalyticsQuery,
    response: A.CourseAnalytics,
    description: `The course row plus a progress distribution, a lesson funnel in course order (opened, completed, drop-off, video watch %), each quiz's results and attempts to pass, a weekly series and the number of at-risk learners. ${RISK} ${PERIOD} ${TIME}`,
  },
  {
    name: "list_learner_analytics",
    method: "get",
    path: "/analytics/learners",
    tag: "Analytics",
    summary: "Per-learner performance and risk",
    scope: "analytics:read",
    query: A.LearnerAnalyticsListQuery,
    response: A.LearnerAnalyticsRow,
    list: true,
    description: `One row per learner: enrolments, completed courses, progress, lessons completed, quiz results, certificates, last activity and risk. at_risk=true lists only learners at risk; course_id narrows the figures to one course. ${RISK} ${PERIOD} ${CURSOR}`,
  },
  {
    name: "get_learner_analytics",
    method: "get",
    path: "/analytics/learners/{id}",
    tag: "Analytics",
    summary: "One learner's performance across courses",
    scope: "analytics:read",
    query: A.LearnerAnalyticsQuery,
    response: A.LearnerAnalytics,
    description: `Each course (progress, lessons, days to complete, last activity, quiz average, risk), quiz totals, exam results, assignments, certificates and video watch time. ${RISK} ${TIME}`,
  },
];

/** Extra named schemas for OpenAPI components. */
export const ANALYTICS_NAMED_SCHEMAS: Array<[string, z.ZodType]> = [
  ["AnalyticsOverview", A.AnalyticsOverview],
  ["CourseAnalyticsRow", A.CourseAnalyticsRow],
  ["CourseAnalytics", A.CourseAnalytics],
  ["LearnerAnalyticsRow", A.LearnerAnalyticsRow],
  ["LearnerAnalytics", A.LearnerAnalytics],
];
