import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { emitEvent } from "@/lib/integrations/events";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";
import { certificateDesignSchema } from "@/lib/certificates/design";
import { makeSerial } from "@/lib/certificates/award";

/**
 * Certificate templates and awards: the writes shared by the admin routes
 * (app/api/tenant/certificates/**) and the Developer API / MCP
 * (app/api/v1/certificates/**).
 */

export const CertificateCreateInput = z
  .object({
    name: z.string().min(1).max(200),
    courseId: z.string().min(1).nullable().optional(),
    programmeId: z.string().min(1).nullable().optional(),
    contentJson: certificateDesignSchema.partial().optional(),
  })
  .refine((b) => !(b.courseId && b.programmeId), {
    message: "A certificate links to a course OR a programme, not both.",
    path: ["courseId"],
  });

export const CertificateAttachInput = z
  .object({
    courseId: z.string().min(1).optional().describe("Award this template when a learner completes the course."),
    programmeId: z.string().min(1).optional().describe("Award this template when a learner completes the programme."),
  })
  .refine((b) => Boolean(b.courseId) !== Boolean(b.programmeId), {
    message: "Send exactly one of courseId or programmeId.",
    path: ["courseId"],
  });

export async function findCertificate(tenantId: string, id: string) {
  const certificate = await prisma.certificate.findFirst({ where: { id, tenantId } });
  if (!certificate) throw new DomainError(404, "not_found", "Certificate not found.");
  return certificate;
}

async function assertLinkTargets(tenantId: string, courseId?: string | null, programmeId?: string | null) {
  if (courseId) {
    const course = await prisma.course.findFirst({ where: { id: courseId, tenantId }, select: { id: true } });
    if (!course) throw new DomainError(400, "invalid_course", "Course not found in this tenant.");
  }
  if (programmeId) {
    const programme = await prisma.programme.findFirst({ where: { id: programmeId, tenantId }, select: { id: true } });
    if (!programme) throw new DomainError(400, "invalid_programme", "Programme not found in this tenant.");
  }
}

export async function createCertificateTemplate(actor: ServiceActor, input: z.input<typeof CertificateCreateInput>) {
  const body = CertificateCreateInput.parse(input);
  await assertLinkTargets(actor.tenantId, body.courseId, body.programmeId);
  const certificate = await prisma.certificate.create({
    data: {
      tenantId: actor.tenantId,
      name: body.name,
      courseId: body.courseId ?? null,
      programmeId: body.programmeId ?? null,
      contentJson: certificateDesignSchema.parse(body.contentJson ?? {}) as object,
    },
  });
  await audit({
    ...auditFields(actor),
    action: "certificate.create",
    targetType: "Certificate",
    targetId: certificate.id,
    after: { name: certificate.name },
  });
  return certificate;
}

/** Link a template to one course or programme (replacing any previous link). */
export async function attachCertificateTemplate(actor: ServiceActor, id: string, input: z.input<typeof CertificateAttachInput>) {
  const body = CertificateAttachInput.parse(input);
  const before = await findCertificate(actor.tenantId, id);
  await assertLinkTargets(actor.tenantId, body.courseId, body.programmeId);
  const certificate = await prisma.certificate.update({
    where: { id },
    data: { courseId: body.courseId ?? null, programmeId: body.programmeId ?? null },
  });
  await audit({
    ...auditFields(actor),
    action: "certificate.attach",
    targetType: "Certificate",
    targetId: id,
    before: { courseId: before.courseId, programmeId: before.programmeId },
    after: { courseId: certificate.courseId, programmeId: certificate.programmeId },
  });
  return certificate;
}

/** Unlink a template: it stays, and awards already issued keep their serials. */
export async function detachCertificateTemplate(actor: ServiceActor, id: string) {
  const before = await findCertificate(actor.tenantId, id);
  const certificate = await prisma.certificate.update({ where: { id }, data: { courseId: null, programmeId: null } });
  await audit({
    ...auditFields(actor),
    action: "certificate.detach",
    targetType: "Certificate",
    targetId: id,
    before: { courseId: before.courseId, programmeId: before.programmeId },
  });
  return certificate;
}

/**
 * Issue one template to a learner by hand. Idempotent: a learner already
 * holding it keeps the existing award (and serial). `certificate.issued` fires
 * on a new award only.
 */
export async function issueCertificate(actor: ServiceActor, certificateId: string, clientId: string) {
  const certificate = await findCertificate(actor.tenantId, certificateId);
  const client = await prisma.client.findFirst({ where: { id: clientId, tenantId: actor.tenantId }, select: { id: true } });
  if (!client) throw new DomainError(404, "not_found", "Learner not found.");

  const existing = await prisma.certificateAward.findUnique({
    where: { certificateId_clientId: { certificateId, clientId } },
    select: { id: true },
  });
  const award = await prisma.certificateAward.upsert({
    where: { certificateId_clientId: { certificateId, clientId } },
    create: {
      tenantId: actor.tenantId,
      certificateId,
      clientId,
      courseId: certificate.courseId,
      programmeId: certificate.programmeId,
      serial: makeSerial(),
    },
    update: {},
  });
  await audit({
    ...auditFields(actor),
    action: "certificate.award",
    targetType: "CertificateAward",
    targetId: award.id,
    after: { clientId, serial: award.serial },
  });
  if (!existing) {
    await emitEvent(
      actor.tenantId,
      "certificate.issued",
      {
        awardId: award.id,
        certificateId: award.certificateId,
        learnerId: award.clientId,
        courseId: award.courseId,
        programmeId: award.programmeId,
        serial: award.serial,
        issuedAt: award.issuedAt.toISOString(),
      },
      { learnerId: award.clientId }
    );
  }
  return { award, created: !existing };
}

/** Revoke an issued certificate: the award is deleted and its serial stops verifying. */
export async function revokeCertificate(actor: ServiceActor, awardId: string) {
  const award = await prisma.certificateAward.findFirst({ where: { id: awardId, tenantId: actor.tenantId } });
  if (!award) throw new DomainError(404, "not_found", "Certificate award not found.");
  await prisma.certificateAward.delete({ where: { id: awardId } });
  await audit({
    ...auditFields(actor),
    action: "certificate.revoke",
    targetType: "CertificateAward",
    targetId: awardId,
    before: { certificateId: award.certificateId, clientId: award.clientId, serial: award.serial },
  });
}
