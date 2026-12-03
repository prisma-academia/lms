import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { gradeSubmission } from "@/lib/assignments/service";

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_GRADES_WRITE.key);
    const { id } = await ctx.params;
    const grade = await gradeSubmission(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ grade });
  } catch (e) {
    return handleError(e);
  }
}
