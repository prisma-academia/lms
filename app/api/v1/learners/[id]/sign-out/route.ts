import { apiRoute } from "@/lib/api/v1/route";
import { audit } from "@/lib/auth/audit";
import { findLearner } from "@/lib/api/v1/learners";
import { revokeAllSessionsForUser } from "@/lib/auth/session";

/**
 * POST /api/v1/learners/{id}/sign-out — end every academy session the
 * learner has (single logout from the academy's portal). The account is left
 * as it is; the learner can sign in again.
 */
export const POST = apiRoute<{ id: string }>({ scope: "learners:write" }, async (ctx) => {
  const learner = await findLearner(ctx.tenantId, ctx.params.id);
  const sessionsRevoked = await revokeAllSessionsForUser("CLIENT", learner.id);
  await audit({
    ...ctx.auditActor,
    action: "client.signed_out",
    targetType: "Client",
    targetId: learner.id,
    after: { sessionsRevoked },
  });
  return { data: { learnerId: learner.id, sessionsRevoked } };
});
