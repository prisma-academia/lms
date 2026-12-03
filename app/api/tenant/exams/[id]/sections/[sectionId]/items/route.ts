import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { setExamSectionItems } from "@/lib/exams/service";

/** Replace the hand-picked questions of one section, in the order given. */
export async function PUT(request: Request, ctx: { params: Promise<{ id: string; sectionId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id, sectionId } = await ctx.params;
    const count = await setExamSectionItems(staffActor(actor, requestMeta(request)), id, sectionId, await request.json());
    return ok({ count });
  } catch (e) {
    return handleError(e);
  }
}
