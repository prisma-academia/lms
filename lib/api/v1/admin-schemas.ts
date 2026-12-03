import { z } from "zod";
import { ListQuery } from "./schemas";
import * as S from "./schemas";
import { gradeBandsSchema, parseGradeBands, parseSecurity, parseTools, poolRuleSchema, securitySchema, toolsSchema } from "@/lib/exams/settings";
import { questionTypeSchema } from "@/lib/schemas/question";

/**
 * Schemas and serializers for the academy-administration side of /api/v1:
 * programmes, exam authoring, certificates, assignments, messages, staff,
 * settings, the activity log and developer data. Inputs are validated with
 * these (the services re-validate with their own schemas), and the OpenAPI
 * document and MCP tool schemas are generated from them.
 */

const iso = z.string().describe("ISO 8601 date-time");
const isoNullable = iso.nullable();
const isoIn = z.iso.datetime({ offset: true });
const id = z.string().min(1).max(64);
const d = (v: Date | null | undefined): string | null => (v ? v.toISOString() : null);
const dd = (v: Date): string => v.toISOString();

export const Deleted = z.object({ id: z.string(), deleted: z.boolean() });
export const Removed = z.object({ removed: z.boolean() });

/* ───────────────────────────── programmes ───────────────────────────── */

export const ProgrammeEnrollmentCreate = z.object({ learnerId: id });

export const ProgrammeEnrollment = z.object({
  id: z.string(),
  programmeId: z.string(),
  learnerId: z.string(),
  enrolledAt: iso,
  completedAt: isoNullable,
  enrolledCourses: z.number().int().optional().describe("Published courses the learner is now enrolled on (create only)."),
  newCourseEnrollments: z.number().int().optional().describe("How many of those enrolments are new (create only)."),
});

export function programmeEnrollmentOut(
  e: { id: string; programmeId: string; clientId: string; enrolledAt: Date; completedAt: Date | null },
  extra?: { enrolledCourses: number; newCourseEnrollments: number }
): z.infer<typeof ProgrammeEnrollment> {
  return {
    id: e.id,
    programmeId: e.programmeId,
    learnerId: e.clientId,
    enrolledAt: dd(e.enrolledAt),
    completedAt: d(e.completedAt),
    ...(extra ?? {}),
  };
}

export const ProgrammeEnrollmentListQuery = ListQuery.extend({
  learner_id: id.optional(),
  completed: z.enum(["true", "false"]).optional(),
});

/* ───────────────────────────── exam authoring ───────────────────────────── */

const examEnums = {
  kind: z.enum(["COURSE", "STANDALONE"]),
  navigation: z.enum(["FREE", "LINEAR", "SECTION_LOCKED"]),
  resultRelease: z.enum(["IMMEDIATE", "AFTER_CLOSE", "MANUAL"]),
  reviewMode: z.enum(["NONE", "SCORE_ONLY", "ANSWERS", "ANSWERS_WITH_EXPLANATIONS"]),
  calculator: z.enum(["NONE", "BASIC", "SCIENTIFIC"]),
  accessMode: z.enum(["INVITED", "ENROLLED", "ACCESS_CODE"]),
};

const examCode = z.string().trim().max(40).describe("Short code, e.g. MTH101-MOCK: letters, digits, - and _. Stored uppercase; unique in the academy.");

export const ExamCreate = z.object({
  title: z.string().trim().min(1).max(200),
  code: examCode.nullable().optional(),
  kind: examEnums.kind.default("STANDALONE").describe("COURSE exams are tied to a course (courseId required) and open to its enrolees."),
  courseId: id.nullable().optional(),
  durationMin: z.number().int().min(1).max(1440).optional().describe("Default 60."),
});

export const ExamPatch = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  code: examCode.nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  instructionsHtml: z.string().max(20000).nullable().optional().describe("Shown in the lobby before the candidate starts."),
  kind: examEnums.kind.optional(),
  courseId: id.nullable().optional(),
  durationMin: z.number().int().min(1).max(1440).optional(),
  opensAt: isoIn.nullable().optional(),
  closesAt: isoIn.nullable().optional(),
  lateEntryMin: z.number().int().min(0).max(1440).nullable().optional().describe("Minutes after opening a candidate may still begin."),
  attemptsAllowed: z.number().int().min(1).max(20).optional(),
  cooldownMin: z.number().int().min(0).max(43200).nullable().optional(),
  navigation: examEnums.navigation.optional(),
  shuffleQuestions: z.boolean().optional(),
  shuffleOptions: z.boolean().optional(),
  passMark: z.number().int().min(0).max(100).optional().describe("Percent needed to pass."),
  negativeMarking: z.number().min(0).max(1).nullable().optional().describe("Fraction of a question's points deducted for a wrong answer; null = off."),
  gradeBandsJson: gradeBandsSchema.optional().describe("Grade bands, e.g. [{min:70,label:\"A\",remark:\"Excellent\"}]."),
  resultRelease: examEnums.resultRelease.optional(),
  reviewMode: examEnums.reviewMode.optional(),
  calculator: examEnums.calculator.optional(),
  formulaSheetHtml: z.string().max(20000).nullable().optional(),
  toolsJson: toolsSchema.optional().describe("Candidate tools. Replaces the whole object; omitted keys take their defaults."),
  securityJson: securitySchema.optional().describe("Lockdown policy. Replaces the whole object; omitted keys take their defaults."),
  accessMode: examEnums.accessMode.optional().describe("INVITED = candidate list; ENROLLED = the linked course's enrolees; ACCESS_CODE = anyone with accessCode."),
  accessCode: z.string().trim().min(4).max(40).nullable().optional(),
  pinLogin: z.boolean().optional(),
  offlineGraceMin: z.number().int().min(0).max(60).optional(),
  certificateId: id.nullable().optional().describe("Certificate template awarded on a pass."),
});

export const ExamSettings = S.Exam.extend({
  instructionsHtml: z.string().nullable(),
  lateEntryMin: z.number().int().nullable(),
  cooldownMin: z.number().int().nullable(),
  navigation: z.string(),
  shuffleQuestions: z.boolean(),
  shuffleOptions: z.boolean(),
  negativeMarking: z.number().nullable(),
  gradeBands: z.array(z.object({ min: z.number(), label: z.string(), remark: z.string() })),
  reviewMode: z.string(),
  calculator: z.string(),
  formulaSheetHtml: z.string().nullable(),
  tools: z.record(z.string(), z.unknown()),
  security: z.record(z.string(), z.unknown()).describe("The SEB quit password is never returned."),
  accessCode: z.string().nullable(),
  offlineGraceMin: z.number().int(),
  certificateId: z.string().nullable(),
});

type ExamRow = {
  id: string;
  title: string;
  code: string | null;
  description: string | null;
  instructionsHtml: string | null;
  status: string;
  kind: string;
  courseId: string | null;
  durationMin: number;
  opensAt: Date | null;
  closesAt: Date | null;
  lateEntryMin: number | null;
  attemptsAllowed: number;
  cooldownMin: number | null;
  navigation: string;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  passMark: number;
  negativeMarking: number | null;
  gradeBandsJson: unknown;
  resultRelease: string;
  reviewMode: string;
  calculator: string;
  formulaSheetHtml: string | null;
  toolsJson: unknown;
  securityJson: unknown;
  accessMode: string;
  accessCode: string | null;
  pinLogin: boolean;
  offlineGraceMin: number;
  certificateId: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export function examSettingsOut(e: ExamRow): z.infer<typeof ExamSettings> {
  const security = parseSecurity(e.securityJson);
  return {
    id: e.id,
    title: e.title,
    code: e.code,
    description: e.description,
    status: e.status,
    kind: e.kind,
    courseId: e.courseId,
    durationMin: e.durationMin,
    opensAt: d(e.opensAt),
    closesAt: d(e.closesAt),
    passMark: e.passMark,
    attemptsAllowed: e.attemptsAllowed,
    resultRelease: e.resultRelease,
    accessMode: e.accessMode,
    pinLogin: e.pinLogin,
    publishedAt: d(e.publishedAt),
    createdAt: dd(e.createdAt),
    updatedAt: dd(e.updatedAt),
    instructionsHtml: e.instructionsHtml,
    lateEntryMin: e.lateEntryMin,
    cooldownMin: e.cooldownMin,
    navigation: e.navigation,
    shuffleQuestions: e.shuffleQuestions,
    shuffleOptions: e.shuffleOptions,
    negativeMarking: e.negativeMarking,
    gradeBands: parseGradeBands(e.gradeBandsJson),
    reviewMode: e.reviewMode,
    calculator: e.calculator,
    formulaSheetHtml: e.formulaSheetHtml,
    tools: parseTools(e.toolsJson),
    security: { ...security, seb: { ...security.seb, quitPassword: null, quitPasswordSet: Boolean(security.seb.quitPassword) } },
    accessCode: e.accessCode,
    offlineGraceMin: e.offlineGraceMin,
    certificateId: e.certificateId,
  };
}

export const ExamCourseLink = z.object({
  courseId: id.nullable().describe("The course to tie the exam to, or null to make it standalone again."),
});

export const ExamStatusChange = z.object({
  status: z.enum(["DRAFT", "CLOSED", "ARCHIVED"]).describe("DRAFT = unpublish (only before anyone has sat it); CLOSED = stop new attempts; ARCHIVED = hide."),
});

const ChecklistItem = z.object({ key: z.string(), label: z.string(), level: z.enum(["ok", "warn", "error"]), detail: z.string() });

export const ExamPublished = ExamSettings.extend({ checklist: z.array(ChecklistItem) });

export const ExamReadiness = z.object({
  ready: z.boolean(),
  checklist: z.array(ChecklistItem),
  availability: z.object({
    questionCount: z.number().int(),
    fixedCount: z.number().int(),
    poolCount: z.number().int(),
    estimatedTotalPoints: z.number(),
    problems: z.array(z.string()),
    sections: z.array(
      z.object({
        sectionId: z.string(),
        title: z.string(),
        fixedCount: z.number().int(),
        fixedPoints: z.number(),
        rules: z.array(
          z.object({ id: z.string(), sectionId: z.string(), count: z.number().int(), available: z.number().int(), ok: z.boolean(), estimatedPoints: z.number() })
        ),
      })
    ),
  }),
});

export const ExamSection = z.object({
  id: z.string(),
  title: z.string(),
  instructions: z.string().nullable(),
  sortOrder: z.number().int(),
  timeLimitMin: z.number().int().nullable(),
  shuffle: z.boolean(),
  pools: z.array(poolRuleSchema).describe("Random draw rules."),
  items: z.array(
    z.object({
      id: z.string(),
      questionId: z.string(),
      points: z.number().int().nullable().describe("Override for this exam; null = the question's own points."),
      question: z.object({
        id: z.string(),
        type: z.string(),
        prompt: z.string(),
        points: z.number(),
        difficulty: z.string().nullable(),
        bankId: z.string(),
        bankName: z.string(),
      }),
    })
  ),
});

export const SectionReorder = z.object({
  sectionIds: z.array(id).min(1).max(100).describe("Every section of the exam, in the new order."),
});

export const SectionItemsResult = z.object({
  count: z.number().int().describe("Questions now placed by hand in the section."),
  added: z.number().int().optional(),
});

export const SittingCreate = z.object({
  name: z.string().trim().min(1).max(120),
  startsAt: isoIn.nullable().optional(),
  endsAt: isoIn.nullable().optional(),
  venue: z.string().max(200).nullable().optional(),
  capacity: z.number().int().min(1).max(100000).nullable().optional(),
  ipAllowlist: z.array(z.string().trim().min(1).max(64)).max(50).optional().describe("IP addresses or CIDR ranges candidates must start from."),
});

export const BankQuestionQuery = z.object({
  bank_id: id.describe("The question bank to search (list_question_banks)."),
  q: z.string().max(200).optional().describe("Text in the prompt."),
  type: questionTypeSchema.optional(),
  difficulty: z.enum(["EASY", "MEDIUM", "HARD", "none"]).optional(),
  tag_id: id.optional(),
});

export const BankQuestionResults = z.object({
  truncated: z.boolean().describe("More than 300 matched; narrow the search."),
  questions: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      prompt: z.string(),
      points: z.number(),
      difficulty: z.string().nullable(),
      inPassage: z.boolean(),
      tags: z.array(z.object({ id: z.string(), name: z.string() })),
      usedInSectionId: z.string().nullable().describe("The section of this exam already holding it, if any."),
    })
  ),
});

/* ───────────────────────────── certificates ───────────────────────────── */

export const CertificateTemplateListQuery = ListQuery.extend({
  course_id: id.optional(),
  programme_id: id.optional(),
});

export const CertificateTemplate = z.object({
  id: z.string(),
  name: z.string(),
  courseId: z.string().nullable(),
  programmeId: z.string().nullable(),
  awardCount: z.number().int().optional(),
  createdAt: iso,
  updatedAt: iso,
});

export function certificateTemplateOut(c: {
  id: string;
  name: string;
  courseId: string | null;
  programmeId: string | null;
  createdAt: Date;
  updatedAt: Date;
  _count?: { awards: number };
}): z.infer<typeof CertificateTemplate> {
  return {
    id: c.id,
    name: c.name,
    courseId: c.courseId,
    programmeId: c.programmeId,
    ...(c._count ? { awardCount: c._count.awards } : {}),
    createdAt: dd(c.createdAt),
    updatedAt: dd(c.updatedAt),
  };
}

export const CertificateTemplateCreate = z.object({
  name: z.string().min(1).max(200),
  courseId: id.nullable().optional().describe("Awarded automatically when a learner completes this course."),
  programmeId: id.nullable().optional().describe("Or: awarded when a learner completes this programme. Not both."),
});

export const CertificateAttach = z.object({
  courseId: id.optional().describe("Award on completing this course."),
  programmeId: id.optional().describe("Or: award on completing this programme. Send exactly one."),
});

export const CertificateIssue = z.object({
  certificateId: id.describe("The template (list_certificate_templates)."),
  learnerId: id,
});

/* ───────────────────────────── assignments ───────────────────────────── */

export const AssignmentListQuery = ListQuery.extend({
  course_id: id.optional(),
  published: z.enum(["true", "false"]).optional(),
});

export const Assignment = z.object({
  id: z.string(),
  courseId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  type: z.string(),
  maxPoints: z.number().int(),
  dueAt: isoNullable,
  published: z.boolean(),
  publishedAt: isoNullable,
  submissionCount: z.number().int().optional(),
  createdAt: iso,
  updatedAt: iso,
});

export function assignmentOut(a: {
  id: string;
  courseId: string;
  title: string;
  description: string | null;
  type: string;
  maxPoints: number;
  dueAt: Date | null;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  _count?: { submissions: number };
}): z.infer<typeof Assignment> {
  return {
    id: a.id,
    courseId: a.courseId,
    title: a.title,
    description: a.description,
    type: a.type,
    maxPoints: a.maxPoints,
    dueAt: d(a.dueAt),
    published: a.publishedAt !== null,
    publishedAt: d(a.publishedAt),
    ...(a._count ? { submissionCount: a._count.submissions } : {}),
    createdAt: dd(a.createdAt),
    updatedAt: dd(a.updatedAt),
  };
}

export const Grade = z.object({
  points: z.number().int(),
  maxPoints: z.number().int(),
  feedback: z.string().nullable(),
  gradedAt: iso,
});

function gradeOut(g: { points: number; maxPoints: number; feedback: string | null; gradedAt: Date }): z.infer<typeof Grade> {
  return { points: g.points, maxPoints: g.maxPoints, feedback: g.feedback, gradedAt: dd(g.gradedAt) };
}

export const SubmissionListQuery = ListQuery.extend({
  status: z.enum(["SUBMITTED", "GRADED", "RETURNED"]).optional(),
  learner_id: id.optional(),
});

export const Submission = z.object({
  id: z.string(),
  assignmentId: z.string(),
  learnerId: z.string(),
  status: z.string(),
  textBody: z.string().nullable(),
  linkUrl: z.string().nullable(),
  hasFile: z.boolean().describe("A file was uploaded (download it from the admin screen)."),
  submittedAt: iso,
  updatedAt: iso,
  grade: Grade.nullable(),
});

export function submissionOut(s: {
  id: string;
  assignmentId: string;
  clientId: string;
  status: string;
  textBody: string | null;
  linkUrl: string | null;
  fileKey: string | null;
  submittedAt: Date;
  updatedAt: Date;
  grade: { points: number; maxPoints: number; feedback: string | null; gradedAt: Date } | null;
}): z.infer<typeof Submission> {
  return {
    id: s.id,
    assignmentId: s.assignmentId,
    learnerId: s.clientId,
    status: s.status,
    textBody: s.textBody,
    linkUrl: s.linkUrl,
    hasFile: Boolean(s.fileKey),
    submittedAt: dd(s.submittedAt),
    updatedAt: dd(s.updatedAt),
    grade: s.grade ? gradeOut(s.grade) : null,
  };
}

export const GradeResult = Grade.extend({ submissionId: z.string(), learnerId: z.string() });

export function gradeResultOut(g: {
  submissionId: string;
  clientId: string;
  points: number;
  maxPoints: number;
  feedback: string | null;
  gradedAt: Date;
}): z.infer<typeof GradeResult> {
  return { submissionId: g.submissionId, learnerId: g.clientId, ...gradeOut(g) };
}

/* ───────────────────────────── messages ───────────────────────────── */

export const MessageSend = z.object({
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(10000).describe("Plain text."),
  category: z.enum(["MESSAGE", "ANNOUNCEMENT", "REMINDER"]).default("MESSAGE"),
  audience: z
    .enum(["ALL", "LEARNER", "GROUP", "COURSE"])
    .describe("ALL = every learner; LEARNER = learnerId; GROUP = groupId's members; COURSE = everyone enrolled on courseId."),
  learnerId: id.optional(),
  groupId: id.optional(),
  courseId: id.optional(),
});

export const MessageSent = z.object({
  id: z.string(),
  subject: z.string(),
  category: z.string(),
  audience: z.string(),
  learnerId: z.string().nullable(),
  groupId: z.string().nullable(),
  courseId: z.string().nullable(),
  recipientCount: z.number().int(),
  createdAt: iso,
});

/* ───────────────────────────── staff ───────────────────────────── */

export const StaffListQuery = ListQuery.extend({
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  email: z.email().optional().describe("Exact email match."),
});

export const StaffMember = z.object({
  id: z.string(),
  email: z.string(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  otherName: z.string().nullable(),
  phone: z.string().nullable(),
  status: z.string(),
  isOwner: z.boolean(),
  role: z.string().nullable().describe('"Owner", the name of the role template whose permissions match exactly, or null for a custom set.'),
  groups: z.array(z.string()).describe("Staff group names."),
  permissions: z.array(z.string()),
  createdAt: iso,
  lastLoginAt: isoNullable,
});

const permKey = (perms: string[]) => [...new Set(perms)].sort().join(",");

/** Name a staff member's role: owner, the role template with exactly their permissions, or null. */
export function roleNameFor(user: { isOwner: boolean; permissions: string[] }, roles: Array<{ name: string; permissions: string[] }>): string | null {
  if (user.isOwner) return "Owner";
  const key = permKey(user.permissions);
  return roles.find((r) => permKey(r.permissions) === key)?.name ?? null;
}

export function staffOut(
  u: {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    otherName: string | null;
    phone: string | null;
    status: string;
    isOwner: boolean;
    permissions: string[];
    createdAt: Date;
    lastLoginAt: Date | null;
    groupMemberships: Array<{ group: { name: string } }>;
  },
  roles: Array<{ name: string; permissions: string[] }>
): z.infer<typeof StaffMember> {
  return {
    id: u.id,
    email: u.email,
    firstName: u.firstName,
    lastName: u.lastName,
    otherName: u.otherName,
    phone: u.phone,
    status: u.status,
    isOwner: u.isOwner,
    role: roleNameFor(u, roles),
    groups: u.groupMemberships.map((m) => m.group.name),
    permissions: [...u.permissions].sort(),
    createdAt: dd(u.createdAt),
    lastLoginAt: d(u.lastLoginAt),
  };
}

/** Never select passwordHash, lockout counters or anything else private. */
export const STAFF_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  otherName: true,
  phone: true,
  status: true,
  isOwner: true,
  permissions: true,
  createdAt: true,
  lastLoginAt: true,
  groupMemberships: { select: { group: { select: { name: true } } } },
} as const;

/* ───────────────────────────── settings ───────────────────────────── */

export const AcademySettings = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  url: z.string().describe("The academy's site."),
  tagline: z.string().nullable(),
  timezone: z.string(),
  locale: z.string(),
  currency: z.string(),
  branding: z.object({
    primaryColor: z.string(),
    themePreset: z.string(),
    themePrimaryOverride: z.boolean(),
    logoUrl: z.string().nullable(),
    faviconUrl: z.string().nullable(),
    ogImageUrl: z.string().nullable(),
    heroImageUrl: z.string().nullable(),
  }),
  seo: z.object({ metaTitle: z.string().nullable(), metaDescription: z.string().nullable() }),
  contact: z.object({
    email: z.string().nullable(),
    phone: z.string().nullable(),
    website: z.string().nullable(),
    address: z.string().nullable(),
    country: z.string().nullable(),
  }),
  enabledModules: z.array(z.string()),
  createdAt: iso,
});

/* ───────────────────────────── activity log ───────────────────────────── */

export const AuditListQuery = ListQuery.extend({
  action: z.string().min(1).max(100).optional().describe('Exact action, e.g. "course.update", or a prefix ending in "." / "*", e.g. "exam." or "exam.*".'),
  actor_type: z.enum(["PLATFORM_USER", "TENANT_USER", "CLIENT", "SYSTEM", "API_KEY"]).optional(),
  actor_id: id.optional(),
  target_type: z.string().min(1).max(60).optional().describe('e.g. "Course", "Exam", "Programme".'),
  target_id: id.optional(),
  since: z.iso.datetime({ offset: true }).optional().describe("Entries at or after this instant (same as updated_since)."),
});

export const ActivityLogEntry = z.object({
  id: z.string(),
  action: z.string(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  createdAt: iso,
});

export function activityOut(a: {
  id: string;
  action: string;
  actorType: string;
  actorId: string | null;
  targetType: string | null;
  targetId: string | null;
  beforeJson: unknown;
  afterJson: unknown;
  createdAt: Date;
}): z.infer<typeof ActivityLogEntry> {
  return {
    id: a.id,
    action: a.action,
    actorType: a.actorType,
    actorId: a.actorId,
    targetType: a.targetType,
    targetId: a.targetId,
    before: a.beforeJson ?? null,
    after: a.afterJson ?? null,
    createdAt: dd(a.createdAt),
  };
}

/* ───────────────────────────── developer data ───────────────────────────── */

export const WebhookEventListQuery = ListQuery.extend({
  type: z.string().min(1).max(60).optional().describe('e.g. "enrollment.created".'),
});

export const WebhookEventOut = z.object({
  id: z.string(),
  type: z.string(),
  payload: z.unknown(),
  deliveryCount: z.number().int(),
  createdAt: iso,
});

export function webhookEventOut(e: { id: string; type: string; payloadJson: unknown; createdAt: Date; _count: { deliveries: number } }): z.infer<typeof WebhookEventOut> {
  return { id: e.id, type: e.type, payload: e.payloadJson, deliveryCount: e._count.deliveries, createdAt: dd(e.createdAt) };
}

export const WebhookDeliveryListQuery = ListQuery.extend({
  event_id: id.optional(),
  endpoint_id: id.optional(),
  status: z.enum(["PENDING", "SUCCEEDED", "FAILED", "DEAD"]).optional(),
});

export const WebhookDeliveryOut = z.object({
  id: z.string(),
  eventId: z.string(),
  eventType: z.string(),
  endpointId: z.string(),
  endpointUrl: z.string(),
  status: z.string(),
  attempt: z.number().int(),
  nextAttemptAt: isoNullable,
  lastAttemptAt: isoNullable,
  responseStatus: z.number().int().nullable(),
  responseBody: z.string().nullable().describe("First 2 KB of the endpoint's response."),
  errorMessage: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  createdAt: iso,
  updatedAt: iso,
});

export function webhookDeliveryOut(w: {
  id: string;
  eventId: string;
  endpointId: string;
  status: string;
  attempt: number;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  responseStatus: number | null;
  responseBody: string | null;
  errorMessage: string | null;
  durationMs: number | null;
  createdAt: Date;
  updatedAt: Date;
  event: { type: string };
  endpoint: { url: string };
}): z.infer<typeof WebhookDeliveryOut> {
  return {
    id: w.id,
    eventId: w.eventId,
    eventType: w.event.type,
    endpointId: w.endpointId,
    endpointUrl: w.endpoint.url,
    status: w.status,
    attempt: w.attempt,
    nextAttemptAt: d(w.nextAttemptAt),
    lastAttemptAt: d(w.lastAttemptAt),
    responseStatus: w.responseStatus,
    responseBody: w.responseBody,
    errorMessage: w.errorMessage,
    durationMs: w.durationMs,
    createdAt: dd(w.createdAt),
    updatedAt: dd(w.updatedAt),
  };
}

export const RequestLogListQuery = ListQuery.extend({
  status: z.coerce.number().int().min(100).max(599).optional().describe("Exact HTTP status."),
  errors_only: z.enum(["true", "false"]).optional().describe("Only responses with status 400 or above."),
  transport: z.enum(["rest", "mcp"]).optional(),
  path_prefix: z.string().min(1).max(200).optional().describe('e.g. "/api/v1/courses".'),
});

export const RequestLogOut = z.object({
  id: z.string(),
  requestId: z.string(),
  method: z.string(),
  path: z.string(),
  query: z.string().nullable(),
  status: z.number().int(),
  durationMs: z.number().int(),
  errorCode: z.string().nullable(),
  transport: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: iso,
});

export function requestLogOut(r: {
  id: string;
  requestId: string;
  method: string;
  path: string;
  query: string | null;
  status: number;
  durationMs: number;
  errorCode: string | null;
  transport: string | null;
  ip: string | null;
  createdAt: Date;
}): z.infer<typeof RequestLogOut> {
  return {
    id: r.id,
    requestId: r.requestId,
    method: r.method,
    path: r.path,
    query: r.query,
    status: r.status,
    durationMs: r.durationMs,
    errorCode: r.errorCode,
    transport: r.transport,
    ip: r.ip,
    createdAt: dd(r.createdAt),
  };
}
