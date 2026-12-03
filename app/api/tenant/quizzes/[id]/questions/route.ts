import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { setQuizQuestions } from "@/lib/assessments/service";
import { staffActor } from "@/lib/courses/actor";

/** Replace the full set of questions in a quiz. */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_QUIZZES_WRITE.key);
    const { id } = await ctx.params;
    const result = await setQuizQuestions(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
