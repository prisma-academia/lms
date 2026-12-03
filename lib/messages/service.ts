import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { sendEmail } from "@/lib/email/send";
import { notificationEmail } from "@/lib/email/templates";
import { loadTenantBrandingById } from "@/lib/email/branding";
import { logger } from "@/lib/logger";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";

/**
 * Sending a message to learners: the inbox copy (MessageRecipient), the bell
 * (Notification) and the email, each per the learner's notification
 * preferences. Shared by the admin messages route and the Developer API / MCP.
 */

export type MessageCategory = "MESSAGE" | "ANNOUNCEMENT" | "REMINDER";

export type SendMessageInput = {
  subject: string;
  body: string;
  category?: MessageCategory;
} & (
  | { audience: "ALL" }
  | { audience: "CLIENT"; clientId: string }
  | { audience: "GROUP"; clientGroupId: string }
  /** Everyone enrolled on one course. */
  | { audience: "COURSE"; courseId: string }
);

type Recip = { id: string; email: string; firstName: string | null; lastName: string | null };
const RECIP = { id: true, email: true, firstName: true, lastName: true } as const;

async function recipientsFor(tenantId: string, input: SendMessageInput): Promise<Recip[]> {
  switch (input.audience) {
    case "ALL":
      return prisma.client.findMany({ where: { tenantId }, select: RECIP });
    case "CLIENT": {
      const rows = await prisma.client.findMany({ where: { id: input.clientId, tenantId }, select: RECIP });
      if (rows.length === 0) throw new DomainError(400, "invalid_target", "Client not found.");
      return rows;
    }
    case "GROUP": {
      const group = await prisma.clientGroup.findFirst({ where: { id: input.clientGroupId, tenantId } });
      if (!group) throw new DomainError(400, "invalid_target", "Client group not found.");
      const members = await prisma.clientGroupMembership.findMany({
        where: { groupId: input.clientGroupId },
        include: { client: { select: RECIP } },
      });
      return members.map((m) => m.client);
    }
    case "COURSE": {
      const course = await prisma.course.findFirst({ where: { id: input.courseId, tenantId }, select: { id: true } });
      if (!course) throw new DomainError(400, "invalid_target", "Course not found.");
      const rows = await prisma.enrollment.findMany({
        where: { tenantId, courseId: input.courseId },
        include: { client: { select: RECIP } },
      });
      return rows.map((r) => r.client);
    }
  }
}

export async function sendMessage(actor: ServiceActor, input: SendMessageInput) {
  const category = input.category ?? "MESSAGE";
  const recipients = await recipientsFor(actor.tenantId, input);

  const message = await prisma.message.create({
    data: {
      tenantId: actor.tenantId,
      subject: input.subject,
      body: input.body,
      category,
      senderUserId: actor.userId,
      // The audience column has no course value; a course's enrolees are
      // recorded as a group of learners (the recipient rows say who exactly).
      audience: input.audience === "COURSE" ? "GROUP" : input.audience,
      clientId: input.audience === "CLIENT" ? input.clientId : null,
      clientGroupId: input.audience === "GROUP" ? input.clientGroupId : null,
    },
  });

  if (recipients.length > 0) {
    const ids = recipients.map((r) => r.id);
    const prefs = await prisma.notificationPreference.findMany({ where: { clientId: { in: ids }, category } });
    const prefMap = new Map(prefs.map((p) => [p.clientId, p]));
    const wantsInApp = (cid: string) => prefMap.get(cid)?.inApp ?? true;
    const wantsEmail = (cid: string) => prefMap.get(cid)?.email ?? true;

    await prisma.$transaction([
      prisma.messageRecipient.createMany({
        data: recipients.map((r) => ({ tenantId: actor.tenantId, messageId: message.id, clientId: r.id })),
      }),
      prisma.notification.createMany({
        data: recipients
          .filter((r) => wantsInApp(r.id))
          .map((r) => ({
            tenantId: actor.tenantId,
            clientId: r.id,
            category,
            title: input.subject,
            body: input.body.slice(0, 500),
          })),
      }),
    ]);

    // Email channel: best-effort, never fails the send.
    const emailTargets = recipients.filter((r) => wantsEmail(r.id));
    const branding = await loadTenantBrandingById(actor.tenantId);
    await Promise.allSettled(
      emailTargets.map((r) =>
        sendEmail({
          to: r.email,
          subject: input.subject,
          replyTo: branding.supportEmail,
          fromName: branding.name,
          html: notificationEmail(branding, {
            name: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() || null,
            subject: input.subject,
            body: input.body,
          }),
        }).catch((err) => {
          logger.error({ err, to: r.email }, "notification_email_failed");
        })
      )
    );
  }

  await audit({
    ...auditFields(actor),
    action: "message.send",
    targetType: "Message",
    targetId: message.id,
    after: { subject: message.subject, recipients: recipients.length, ...(input.audience === "COURSE" ? { courseId: input.courseId } : {}) },
  });
  return { message, recipientCount: recipients.length };
}
