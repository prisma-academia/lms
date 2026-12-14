import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { sendEmail } from "@/lib/email/send";
import { enrollmentConfirmationEmail } from "@/lib/email/templates";
import { loadTenantBrandingById } from "@/lib/email/branding";
import { emitEvent } from "@/lib/integrations/events";
import { logger } from "@/lib/logger";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";

/**
 * Programme writes, shared by the admin routes (app/api/tenant/programmes/**)
 * and the Developer API / MCP (app/api/v1/programmes/**). Every function takes
 * the actor explicitly and re-checks tenant ownership of each id it is handed.
 */

const SLUG = z.string().min(1).max(80).regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens.");

export const ProgrammeCreateInput = z.object({
  title: z.string().min(1).max(200),
  slug: SLUG,
  description: z.string().max(5000).optional(),
  priceCents: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).optional(),
});

export const ProgrammePatchInput = z.object({
  title: z.string().min(1).max(200).optional(),
  slug: SLUG.optional(),
  description: z.string().max(5000).nullable().optional(),
  priceCents: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).optional(),
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
  visibility: z.enum(["PUBLIC", "PRIVATE"]).optional(),
  thumbnailKey: z.string().max(300).nullable().optional(),
});

const ProgrammeCourseItem = z.object({
  courseId: z.string().min(1),
  required: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
  groupLabel: z.string().max(120).nullable().optional(),
});

export const ProgrammeCoursesInput = z.object({ courses: z.array(ProgrammeCourseItem).max(500) });

export const ProgrammeCourseAddInput = z.object({
  courseId: z.string().min(1),
  required: z.boolean().optional().describe("Required for programme completion (default true)."),
  groupLabel: z.string().max(120).nullable().optional().describe("Optional group heading, e.g. \"Year 1\"."),
  sortOrder: z.number().int().min(0).optional().describe("Position; default is the end of the list."),
});

export const ProgrammeReorderInput = z.object({
  courseIds: z.array(z.string().min(1)).min(1).max(500).describe("Every course of the programme, in the new order."),
});

export async function findProgramme(tenantId: string, id: string) {
  const programme = await prisma.programme.findFirst({ where: { id, tenantId } });
  if (!programme) throw new DomainError(404, "not_found", "Programme not found.");
  return programme;
}

export function programmeCourses(tenantId: string, programmeId: string) {
  return prisma.programmeCourse.findMany({
    where: { tenantId, programmeId },
    orderBy: { sortOrder: "asc" },
    select: { courseId: true, required: true, sortOrder: true, groupLabel: true },
  });
}

export async function createProgramme(actor: ServiceActor, input: z.input<typeof ProgrammeCreateInput>) {
  const body = ProgrammeCreateInput.parse(input);
  const clash = await prisma.programme.findUnique({
    where: { tenantId_slug: { tenantId: actor.tenantId, slug: body.slug } },
  });
  if (clash) throw new DomainError(409, "slug_taken", "Programme slug already in use.");

  const programme = await prisma.programme.create({
    data: {
      tenantId: actor.tenantId,
      title: body.title,
      slug: body.slug,
      description: body.description ?? null,
      priceCents: body.priceCents ?? null,
      currency: body.currency ?? "NGN",
    },
  });
  await audit({
    ...auditFields(actor),
    action: "programme.create",
    targetType: "Programme",
    targetId: programme.id,
    after: { title: programme.title, slug: programme.slug },
  });
  return programme;
}

export async function updateProgramme(actor: ServiceActor, id: string, input: z.input<typeof ProgrammePatchInput>) {
  const body = ProgrammePatchInput.parse(input);
  const before = await findProgramme(actor.tenantId, id);

  if (body.slug && body.slug !== before.slug) {
    const clash = await prisma.programme.findUnique({
      where: { tenantId_slug: { tenantId: actor.tenantId, slug: body.slug } },
    });
    if (clash) throw new DomainError(409, "slug_taken", "Programme slug already in use.");
  }

  const publishedAt = body.status === "PUBLISHED" && before.status !== "PUBLISHED" ? new Date() : before.publishedAt;
  const programme = await prisma.programme.update({ where: { id }, data: { ...body, publishedAt } });
  await audit({
    ...auditFields(actor),
    action: "programme.update",
    targetType: "Programme",
    targetId: programme.id,
    before: { status: before.status, title: before.title },
    after: { status: programme.status, title: programme.title },
  });
  return programme;
}

export async function deleteProgramme(actor: ServiceActor, id: string) {
  const programme = await findProgramme(actor.tenantId, id);
  await prisma.programme.delete({ where: { id } });
  await audit({
    ...auditFields(actor),
    action: "programme.delete",
    targetType: "Programme",
    targetId: id,
    before: { title: programme.title },
  });
}

/** Replace the full set of courses in a programme. Returns how many it now holds. */
export async function setProgrammeCourses(actor: ServiceActor, id: string, input: z.input<typeof ProgrammeCoursesInput>) {
  const { courses } = ProgrammeCoursesInput.parse(input);
  await findProgramme(actor.tenantId, id);

  // De-dupe by courseId, keeping the last occurrence.
  const byId = new Map(courses.map((c) => [c.courseId, c]));
  const items = [...byId.values()];
  if (items.length > 0) {
    const found = await prisma.course.findMany({
      where: { tenantId: actor.tenantId, id: { in: items.map((c) => c.courseId) } },
      select: { id: true },
    });
    if (found.length !== items.length) {
      throw new DomainError(400, "invalid_courses", "One or more courses do not belong to this tenant.");
    }
  }

  await prisma.$transaction([
    prisma.programmeCourse.deleteMany({ where: { programmeId: id } }),
    ...(items.length > 0
      ? [
          prisma.programmeCourse.createMany({
            data: items.map((c, idx) => ({
              tenantId: actor.tenantId,
              programmeId: id,
              courseId: c.courseId,
              required: c.required ?? true,
              sortOrder: c.sortOrder ?? idx,
              groupLabel: c.groupLabel ?? null,
            })),
          }),
        ]
      : []),
  ]);
  await audit({
    ...auditFields(actor),
    action: "programme.set_courses",
    targetType: "Programme",
    targetId: id,
    after: { count: items.length },
  });
  return items.length;
}

/** Add one course (or update its required/group/position when it is already in the programme). */
export async function addProgrammeCourse(actor: ServiceActor, id: string, input: z.input<typeof ProgrammeCourseAddInput>) {
  const body = ProgrammeCourseAddInput.parse(input);
  await findProgramme(actor.tenantId, id);
  const course = await prisma.course.findFirst({ where: { id: body.courseId, tenantId: actor.tenantId }, select: { id: true } });
  if (!course) throw new DomainError(404, "not_found", "Course not found.");

  const last = await prisma.programmeCourse.findFirst({
    where: { programmeId: id },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  const row = await prisma.programmeCourse.upsert({
    where: { programmeId_courseId: { programmeId: id, courseId: body.courseId } },
    create: {
      tenantId: actor.tenantId,
      programmeId: id,
      courseId: body.courseId,
      required: body.required ?? true,
      sortOrder: body.sortOrder ?? (last ? last.sortOrder + 1 : 0),
      groupLabel: body.groupLabel ?? null,
    },
    update: {
      ...(body.required !== undefined ? { required: body.required } : {}),
      ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      ...(body.groupLabel !== undefined ? { groupLabel: body.groupLabel } : {}),
    },
  });
  await audit({
    ...auditFields(actor),
    action: "programme.add_course",
    targetType: "Programme",
    targetId: id,
    after: { courseId: row.courseId, required: row.required, sortOrder: row.sortOrder },
  });
  return row;
}

export async function removeProgrammeCourse(actor: ServiceActor, id: string, courseId: string): Promise<boolean> {
  await findProgramme(actor.tenantId, id);
  const { count } = await prisma.programmeCourse.deleteMany({ where: { programmeId: id, courseId, tenantId: actor.tenantId } });
  if (count > 0) {
    await audit({
      ...auditFields(actor),
      action: "programme.remove_course",
      targetType: "Programme",
      targetId: id,
      before: { courseId },
    });
  }
  return count > 0;
}

export async function reorderProgrammeCourses(actor: ServiceActor, id: string, input: z.input<typeof ProgrammeReorderInput>) {
  const { courseIds } = ProgrammeReorderInput.parse(input);
  await findProgramme(actor.tenantId, id);
  const rows = await prisma.programmeCourse.findMany({ where: { programmeId: id }, select: { id: true, courseId: true } });
  const byCourse = new Map(rows.map((r) => [r.courseId, r.id]));
  if (courseIds.length !== rows.length || new Set(courseIds).size !== courseIds.length || courseIds.some((c) => !byCourse.has(c))) {
    throw new DomainError(400, "invalid_order", "List every course of this programme exactly once.");
  }
  await prisma.$transaction(
    courseIds.map((courseId, i) => prisma.programmeCourse.update({ where: { id: byCourse.get(courseId)! }, data: { sortOrder: i } }))
  );
  await audit({ ...auditFields(actor), action: "programme.reorder_courses", targetType: "Programme", targetId: id, after: { courseIds } });
}

/**
 * Manually onboard a learner into a programme: enrols them on every PUBLISHED
 * course of the programme and records the programme membership. Works for
 * private/paid programmes too (staff-driven onboarding, no checkout).
 *
 * `enrollment.created` fires for each course enrolment that is new. The
 * confirmation email goes on the first programme enrolment; the admin screen
 * passes `emailOnRepeat` to keep sending it on every click, as it always has.
 */
export async function enrollInProgramme(
  actor: ServiceActor,
  programmeId: string,
  clientId: string,
  opts: { emailOnRepeat?: boolean } = {}
) {
  const programme = await prisma.programme.findFirst({
    where: { id: programmeId, tenantId: actor.tenantId },
    include: { courses: { include: { course: { select: { id: true, status: true } } } } },
  });
  if (!programme) throw new DomainError(404, "not_found", "Programme not found.");

  const client = await prisma.client.findFirst({ where: { id: clientId, tenantId: actor.tenantId } });
  if (!client) throw new DomainError(404, "not_found", "Learner not found.");

  const courseIds = programme.courses.filter((pc) => pc.course.status === "PUBLISHED").map((pc) => pc.courseId);
  if (courseIds.length === 0) {
    throw new DomainError(400, "no_courses", "This programme has no published courses to enroll in.");
  }

  const already = await prisma.enrollment.findMany({
    where: { clientId, courseId: { in: courseIds } },
    select: { courseId: true },
  });
  const had = new Set(already.map((e) => e.courseId));
  let enrolled = 0;
  const fresh: Array<{ id: string; courseId: string; enrolledAt: Date }> = [];
  for (const courseId of courseIds) {
    const e = await prisma.enrollment.upsert({
      where: { courseId_clientId: { courseId, clientId } },
      create: { tenantId: actor.tenantId, courseId, clientId },
      update: {},
    });
    enrolled += 1;
    if (!had.has(courseId)) fresh.push(e);
  }

  // Programme-level membership too: course enrolments alone cannot express it,
  // and library items assigned to a programme resolve through here.
  const existing = await prisma.programmeEnrollment.findUnique({
    where: { programmeId_clientId: { programmeId, clientId } },
    select: { id: true },
  });
  const membership = await prisma.programmeEnrollment.upsert({
    where: { programmeId_clientId: { programmeId, clientId } },
    create: { tenantId: actor.tenantId, programmeId, clientId },
    update: {},
  });

  await audit({
    ...auditFields(actor),
    action: "programme.manual_enroll",
    targetType: "Programme",
    targetId: programmeId,
    after: { clientId, courses: enrolled },
  });

  for (const e of fresh) {
    await emitEvent(
      actor.tenantId,
      "enrollment.created",
      { enrollmentId: e.id, learnerId: client.id, courseId: e.courseId, enrolledAt: e.enrolledAt.toISOString(), programmeId },
      { learnerId: client.id }
    );
  }

  // Confirmation email, best-effort. Not for portal-managed learners: the portal tells them
  // (enrollment.created above) and they cannot sign in here directly.
  if (client.email && !client.managedExternally && (!existing || opts.emailOnRepeat)) {
    try {
      const branding = await loadTenantBrandingById(actor.tenantId);
      await sendEmail({
        to: client.email,
        subject: `You're enrolled — ${programme.title}`,
        replyTo: branding.supportEmail,
        fromName: branding.name,
        html: enrollmentConfirmationEmail(branding, {
          name: `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim() || null,
          itemName: programme.title,
          itemType: "programme",
          actionUrl: `${branding.appOrigin}/my-courses`,
        }),
      });
    } catch (err) {
      logger.error({ err, programmeId }, "enrollment_email_failed");
    }
  }
  return { membership, enrolledCourses: enrolled, newCourseEnrollments: fresh.length, created: !existing };
}
