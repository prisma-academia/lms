import { z } from "zod";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { requestMeta } from "@/lib/auth/audit";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { updateLearner } from "@/lib/api/v1/learners";

const Body = z.object({ managed: z.boolean() });

/**
 * POST { managed } — hand a learner's account to the academy's portal
 * (read-only for the learner) or back to the academy. Audited and announced
 * (`learner.updated`) by updateLearner.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_CLIENTS_WRITE.key);
    const { id } = await ctx.params;
    const { managed } = Body.parse(await request.json());
    const meta = requestMeta(request);
    const { learner } = await updateLearner(actor.tenantId, id, { managedExternally: managed }, {
      actorType: "TENANT_USER",
      actorId: actor.userId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return ok({ managedExternally: learner.managedExternally });
  } catch (e) {
    return handleError(e);
  }
}
