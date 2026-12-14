import { apiRoute } from "@/lib/api/v1/route";
import { SsoLaunch } from "@/lib/api/v1/schemas";
import * as out from "@/lib/api/v1/serialize";
import { audit } from "@/lib/auth/audit";
import { issueLoginLink } from "@/lib/auth/login-link";
import { provisionLearner, resolveCourses, resolveGroups } from "@/lib/learners/provision";

/**
 * POST /api/v1/sso/launch — sign a learner in from your portal in one call.
 *
 * Creates or updates the learner by `externalId`, enrols them on `courseIds`
 * (needs enrollments:write) and adds them to `groupIds` (needs groups:write),
 * then returns a single-use sign-in URL for the browser. With
 * `managedExternally` (default true) the account is read-only for the learner
 * in the academy: your system owns it.
 */
export const POST = apiRoute({ scope: "learners:write" }, async (ctx) => {
  const body = ctx.json(SsoLaunch);
  if (body.courseIds?.length) ctx.requireScope("enrollments:write");
  if (body.groupIds?.length) ctx.requireScope("groups:write");

  // References first, so a bad id fails before anything is written.
  const courseIds = await resolveCourses(ctx.tenantId, body.courseIds, true);
  const groupIds = await resolveGroups(ctx.tenantId, body.groupIds, { strict: true, byNameToo: false });

  const result = await provisionLearner(
    ctx.tenantId,
    {
      externalId: body.externalId,
      email: body.email,
      firstName: body.firstName,
      lastName: body.lastName,
      otherName: body.otherName,
      phone: body.phone,
      profile: body.profile,
      managedExternally: body.managedExternally,
    },
    { create: true, courseIds, groupIds, by: ctx.auditActor }
  );

  const link = await issueLoginLink({
    tenantId: ctx.tenantId,
    tenantSlug: ctx.tenantSlug,
    clientId: result.learner.id,
    redirectPath: body.redirectPath ?? null,
    expiresInMinutes: body.expiresInMinutes,
    apiKeyId: ctx.key.keyId,
  });
  await audit({
    ...ctx.auditActor,
    action: "client.login_link_created",
    targetType: "Client",
    targetId: result.learner.id,
    after: { expiresAt: link.expiresAt.toISOString(), via: "sso_launch" },
  });

  return {
    data: {
      learner: out.learner(result.learner),
      created: result.created,
      url: link.url,
      expiresAt: link.expiresAt.toISOString(),
      enrolled: result.enrolled,
      groupsAdded: result.groupsAdded,
    },
    status: 201,
  };
});
