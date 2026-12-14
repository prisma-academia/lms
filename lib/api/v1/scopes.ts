/**
 * What a Developer API key may do. Scopes are coarse on purpose: an academy
 * picks a preset, and each scope maps to a whole resource family.
 */
export const API_SCOPES = {
  "learners:read": "Read learners",
  "learners:write": "Create, update, suspend learners and mint sign-in links",
  "groups:read": "Read learner groups and their members",
  "groups:write": "Create, update, delete groups and change members",
  "courses:read": "Read courses, programmes, modules and lessons (including lesson content)",
  "courses:write": "Create, edit, publish and delete courses, modules and lessons",
  "assessments:read": "Read question banks, questions and quizzes",
  "assessments:write": "Create and edit question banks, questions and quizzes",
  "library:read": "Read the media library (folders, items, processing status, captions)",
  "library:write": "Upload or import media, add captions, reprocess",
  "programmes:write": "Create and edit programmes and their courses",
  "enrollments:read": "Read enrolments and progress",
  "enrollments:write": "Enrol and unenrol learners",
  "exams:read": "Read exams, sittings and candidates",
  "exams:write": "Create and edit exams, add candidates (PINs), publish and release results",
  "results:read": "Read exam attempts / results and quiz attempts",
  "certificates:read": "Read certificate templates and issued certificates",
  "certificates:write": "Attach certificate templates to courses; issue and revoke certificates",
  "assignments:read": "Read assignments and submissions",
  "assignments:write": "Create and edit assignments; grade submissions",
  "messages:write": "Send messages and announcements to learners",
  "staff:read": "Read staff members and their roles",
  "settings:read": "Read academy settings and branding",
  "audit:read": "Read the academy activity log",
  "payments:read": "Read course / programme payments and fees",
  "events:read": "Read calendar events and live classes",
  "events:write": "Create, update, delete calendar events",
  "webhooks:manage": "Subscribe and unsubscribe webhooks (REST hooks)",
  "analytics:read": "Read learner, course and cohort performance analytics",
} as const;

export type ApiScope = keyof typeof API_SCOPES;

export const ALL_API_SCOPES = Object.keys(API_SCOPES) as ApiScope[];

export function isApiScope(s: string): s is ApiScope {
  return Object.prototype.hasOwnProperty.call(API_SCOPES, s);
}

export const SCOPE_PRESETS: Record<"readonly" | "learner_sync" | "exams" | "course_author" | "full", { label: string; description: string; scopes: ApiScope[] }> = {
  readonly: {
    label: "Read-only",
    description: "Every :read scope. For reporting and dashboards.",
    scopes: ALL_API_SCOPES.filter((s) => s.endsWith(":read")),
  },
  learner_sync: {
    label: "Learner sync",
    description: "Keep learners, groups and enrolments in step with a school portal, HR or CRM.",
    scopes: ["learners:read", "learners:write", "groups:read", "groups:write", "courses:read", "enrollments:read", "enrollments:write"],
  },
  exams: {
    label: "Exams",
    description: "Register candidates, issue PINs, pull and release results.",
    scopes: ["exams:read", "exams:write", "results:read", "learners:read", "groups:read"],
  },
  course_author: {
    label: "AI course author (MCP)",
    description: "For AI agents (Claude Code, Codex, Cursor) building courses over MCP: courses, lessons, quizzes, media, exams and certificates.",
    scopes: [
      "courses:read", "courses:write", "assessments:read", "assessments:write", "library:read", "library:write",
      "programmes:write", "exams:read", "exams:write", "certificates:read", "certificates:write", "settings:read",
    ],
  },
  full: {
    label: "Full access",
    description: "Everything, including webhook subscriptions.",
    scopes: [...ALL_API_SCOPES],
  },
};
