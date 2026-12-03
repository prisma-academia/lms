import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";

/**
 * Assignment and grading writes, shared by the admin routes
 * (app/api/tenant/assignments/**, app/api/tenant/submissions/**) and the
 * Developer API / MCP (app/api/v1/assignments/**).
 */

export const AssignmentCreateInput = z.object({
  courseId: z.string().min(1),
  title: z.string().min(1).max(200),
  description: z.string().max(5000).optional(),
  type: z.enum(["TEXT", "FILE", "LINK"]).optional().describe("What the learner hands in (default TEXT)."),
  maxPoints: z.number().int().min(1).max(1000).optional().describe("Default 100."),
  dueAt: z.string().datetime().nullable().optional(),
  publish: z.boolean().optional().describe("Visible to learners straight away (default false: a draft)."),
});

export const AssignmentPatchInput = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(5000).nullable().optional(),
  type: z.enum(["TEXT", "FILE", "LINK"]).optional(),
  maxPoints: z.number().int().min(1).max(1000).optional(),
  dueAt: z.string().datetime().nullable().optional(),
  publish: z.boolean().optional().describe("true publishes (keeping the first publish time); false hides it from learners."),
});

export const GradeInput = z.object({
  points: z.number().int().min(0).describe("0 to the assignment's maxPoints."),
  feedback: z.string().max(5000).nullable().optional(),
});

export async function findAssignment(tenantId: string, id: string) {
  const assignment = await prisma.assignment.findFirst({ where: { id, tenantId } });
  if (!assignment) throw new DomainError(404, "not_found", "Assignment not found.");
  return assignment;
}

export async function createAssignment(actor: ServiceActor, input: z.input<typeof AssignmentCreateInput>) {
  const body = AssignmentCreateInput.parse(input);
  const course = await prisma.course.findFirst({ where: { id: body.courseId, tenantId: actor.tenantId }, select: { id: true } });
  if (!course) throw new DomainError(404, "not_found", "Course not found.");

  const assignment = await prisma.assignment.create({
    data: {
      tenantId: actor.tenantId,
      courseId: body.courseId,
      title: body.title,
      description: body.description ?? null,
      type: body.type ?? "TEXT",
      maxPoints: body.maxPoints ?? 100,
      dueAt: body.dueAt ? new Date(body.dueAt) : null,
      publishedAt: body.publish ? new Date() : null,
    },
  });
  await audit({
    ...auditFields(actor),
    action: "assignment.create",
    targetType: "Assignment",
    targetId: assignment.id,
    after: { title: assignment.title, courseId: assignment.courseId },
  });
  return assignment;
}

export async function updateAssignment(actor: ServiceActor, id: string, input: z.input<typeof AssignmentPatchInput>) {
  const body = AssignmentPatchInput.parse(input);
  const before = await findAssignment(actor.tenantId, id);
  const publishedAt =
    body.publish === undefined ? before.publishedAt : body.publish ? (before.publishedAt ?? new Date()) : null;

  const assignment = await prisma.assignment.update({
    where: { id },
    data: {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.type !== undefined ? { type: body.type } : {}),
      ...(body.maxPoints !== undefined ? { maxPoints: body.maxPoints } : {}),
      ...(body.dueAt !== undefined ? { dueAt: body.dueAt ? new Date(body.dueAt) : null } : {}),
      publishedAt,
    },
  });
  await audit({
    ...auditFields(actor),
    action: "assignment.update",
    targetType: "Assignment",
    targetId: id,
    before: { title: before.title, published: Boolean(before.publishedAt) },
    after: { title: assignment.title, published: Boolean(assignment.publishedAt) },
  });
  return assignment;
}

export async function deleteAssignment(actor: ServiceActor, id: string) {
  const assignment = await findAssignment(actor.tenantId, id);
  await prisma.assignment.delete({ where: { id } });
  await audit({
    ...auditFields(actor),
    action: "assignment.delete",
    targetType: "Assignment",
    targetId: id,
    before: { title: assignment.title },
  });
}

/**
 * Grade (or re-grade) a submission. `assignmentId`, when given, must be the
 * submission's assignment (the API addresses submissions under it).
 */
export async function gradeSubmission(
  actor: ServiceActor,
  submissionId: string,
  input: z.input<typeof GradeInput>,
  opts: { assignmentId?: string } = {}
) {
  const body = GradeInput.parse(input);
  const submission = await prisma.submission.findFirst({
    where: { id: submissionId, tenantId: actor.tenantId, ...(opts.assignmentId ? { assignmentId: opts.assignmentId } : {}) },
    include: { assignment: { select: { courseId: true, maxPoints: true } } },
  });
  if (!submission) throw new DomainError(404, "not_found", "Submission not found.");

  const maxPoints = submission.assignment.maxPoints;
  if (body.points > maxPoints) {
    throw new DomainError(400, "points_exceed_max", `Points cannot exceed ${maxPoints}.`);
  }

  const grade = await prisma.grade.upsert({
    where: { submissionId },
    create: {
      tenantId: actor.tenantId,
      submissionId,
      courseId: submission.assignment.courseId,
      clientId: submission.clientId,
      points: body.points,
      maxPoints,
      feedback: body.feedback ?? null,
      gradedById: actor.userId,
    },
    update: {
      points: body.points,
      maxPoints,
      feedback: body.feedback ?? null,
      gradedById: actor.userId,
      gradedAt: new Date(),
    },
  });
  await prisma.submission.update({ where: { id: submissionId }, data: { status: "GRADED" } });
  await audit({
    ...auditFields(actor),
    action: "submission.grade",
    targetType: "Submission",
    targetId: submissionId,
    after: { points: grade.points, maxPoints },
  });
  return grade;
}
