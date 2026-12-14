import { prisma } from "@/lib/db/client";
import { audit } from "@/lib/auth/audit";
import { DomainError } from "@/lib/api/errors";
import { enrollLearner } from "@/lib/courses/enroll";
import { findLearner, updateLearner, upsertByExternalId } from "@/lib/api/v1/learners";
import { logger } from "@/lib/logger";
import type { ActingAs } from "@/lib/learners/create";
import type { ExternalProfileInput } from "@/lib/learners/profile-sync";

/**
 * Bring a learner from the academy's own portal into step in one go: create
 * or update them by the portal's id (externalId), enrol them on courses, and
 * add them to groups. Shared by the Developer API launch
 * (POST /v1/sso/launch) and the signed-token sign-in (/api/sso/token).
 *
 * Callers resolve course and group references first (`resolveCourses`,
 * `resolveGroups`), so a bad reference fails, or is dropped, before anything
 * is written.
 */

export type ProvisionInput = {
  externalId: string;
  /** Required when the learner has to be created. */
  email?: string;
  firstName?: string;
  lastName?: string;
  otherName?: string;
  phone?: string;
  profile?: ExternalProfileInput;
  managedExternally?: boolean;
};

export type ProvisionResult = {
  learner: Awaited<ReturnType<typeof findLearner>>;
  created: boolean;
  enrolled: { courseId: string; enrollmentId: string; created: boolean }[];
  groupsAdded: string[];
};

export async function provisionLearner(
  tenantId: string,
  input: ProvisionInput,
  opts: { create: boolean; courseIds: string[]; groupIds: string[]; by: ActingAs }
): Promise<ProvisionResult> {
  const fields = {
    ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
    ...(input.lastName !== undefined ? { lastName: input.lastName } : {}),
    ...(input.otherName !== undefined ? { otherName: input.otherName } : {}),
    ...(input.phone !== undefined ? { phone: input.phone } : {}),
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.managedExternally !== undefined ? { managedExternally: input.managedExternally } : {}),
  };

  let learner: ProvisionResult["learner"];
  let created = false;
  const known = await prisma.client.findFirst({ where: { tenantId, externalId: input.externalId }, select: { id: true } });
  if (known) {
    // Already linked: the email is optional here, every other field is a refresh.
    ({ learner } = await updateLearner(tenantId, known.id, { ...fields, ...(input.email ? { email: input.email } : {}) }, opts.by));
  } else {
    if (!input.email) throw new DomainError(400, "email_required", "An email is needed to create or link this learner.");
    ({ learner, created } = await upsertByExternalId(tenantId, input.externalId, { email: input.email, ...fields }, opts.by, {
      create: opts.create,
    }));
  }

  if (learner.status !== "ACTIVE") throw new DomainError(409, "learner_suspended", "This learner is suspended.");

  const enrolled = await Promise.all(
    opts.courseIds.map(async (courseId) => {
      const r = await enrollLearner(tenantId, { clientId: learner.id, courseId });
      if (r.created) {
        await audit({
          actorType: opts.by.actorType,
          actorId: opts.by.actorId,
          action: "enrollment.create",
          tenantId,
          targetType: "Enrollment",
          targetId: r.enrollment.id,
          after: { learnerId: learner.id, courseId, via: "sso" },
          ip: opts.by.ip ?? null,
          userAgent: opts.by.userAgent ?? null,
        });
      }
      return { courseId, enrollmentId: r.enrollment.id, created: r.created };
    })
  );

  let groupsAdded: string[] = [];
  if (opts.groupIds.length) {
    const already = await prisma.clientGroupMembership.findMany({
      where: { tenantId, clientId: learner.id, groupId: { in: opts.groupIds } },
      select: { groupId: true },
    });
    const have = new Set(already.map((m) => m.groupId));
    groupsAdded = opts.groupIds.filter((g) => !have.has(g));
    if (groupsAdded.length) {
      await prisma.clientGroupMembership.createMany({
        data: groupsAdded.map((groupId) => ({ tenantId, groupId, clientId: learner.id })),
        skipDuplicates: true,
      });
      await audit({
        actorType: opts.by.actorType,
        actorId: opts.by.actorId,
        action: "client_group.add_members",
        tenantId,
        targetType: "Client",
        targetId: learner.id,
        after: { groupIds: groupsAdded, via: "sso" },
        ip: opts.by.ip ?? null,
        userAgent: opts.by.userAgent ?? null,
      });
    }
  }

  return { learner, created, enrolled, groupsAdded };
}

const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

/**
 * Published courses named by id or slug. `strict`: an unknown or unpublished
 * one is a 404 (API callers); otherwise it is skipped and logged (a token
 * naming a course that was since unpublished must not block sign-in).
 */
export async function resolveCourses(tenantId: string, refs: string[] | undefined, strict: boolean): Promise<string[]> {
  const wanted = uniq(refs ?? []);
  if (!wanted.length) return [];
  const rows = await prisma.course.findMany({
    where: { tenantId, status: "PUBLISHED", OR: [{ id: { in: wanted } }, { slug: { in: wanted } }] },
    select: { id: true, slug: true },
  });
  const byRef = new Map<string, string>();
  for (const r of rows) {
    byRef.set(r.id, r.id);
    byRef.set(r.slug, r.id);
  }
  const missing = wanted.filter((w) => !byRef.has(w));
  if (missing.length) {
    if (strict) throw new DomainError(404, "course_not_found", `No published course matches: ${missing.slice(0, 5).join(", ")}.`);
    logger.warn({ tenantId, missing }, "sso_course_refs_skipped");
  }
  return uniq(wanted.filter((w) => byRef.has(w)).map((w) => byRef.get(w) as string));
}

/**
 * Groups named by id, or (when `byNameToo`) by your externalId or exact name.
 * Unknown ones are a 404 when strict, else skipped. Groups are never created
 * here: a typo in a portal claim must not make a new cohort.
 */
export async function resolveGroups(
  tenantId: string,
  refs: string[] | undefined,
  opts: { strict: boolean; byNameToo: boolean }
): Promise<string[]> {
  const wanted = uniq(refs ?? []);
  if (!wanted.length) return [];
  const rows = await prisma.clientGroup.findMany({
    where: {
      tenantId,
      OR: [
        { id: { in: wanted } },
        ...(opts.byNameToo ? [{ externalId: { in: wanted } }, { name: { in: wanted } }] : []),
      ],
    },
    select: { id: true, name: true, externalId: true },
  });
  const byRef = new Map<string, string>();
  for (const r of rows) {
    byRef.set(r.id, r.id);
    if (opts.byNameToo) {
      byRef.set(r.name, r.id);
      if (r.externalId) byRef.set(r.externalId, r.id);
    }
  }
  const missing = wanted.filter((w) => !byRef.has(w));
  if (missing.length) {
    if (opts.strict) throw new DomainError(404, "group_not_found", `No group matches: ${missing.slice(0, 5).join(", ")}.`);
    logger.warn({ tenantId, missing }, "sso_group_refs_skipped");
  }
  return uniq(wanted.filter((w) => byRef.has(w)).map((w) => byRef.get(w) as string));
}
