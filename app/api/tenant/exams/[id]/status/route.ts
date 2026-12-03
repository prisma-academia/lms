import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { setExamStatus } from "@/lib/exams/service";

/** Unpublish, close or archive. Publishing has its own route (it runs the checklist). */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id } = await ctx.params;
    const exam = await setExamStatus(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ status: exam.status });
  } catch (e) {
    return handleError(e);
  }
}
