import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { deleteModule, updateModule } from "@/lib/courses/service";
import { staffActor } from "@/lib/courses/actor";

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string; groupId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id: courseId, groupId } = await ctx.params;
    const group = await updateModule(staffActor(actor, requestMeta(request)), courseId, groupId, await request.json());
    return ok({ group });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string; groupId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id: courseId, groupId } = await ctx.params;
    // Lessons in this group are detached (groupId set null) via onDelete: SetNull.
    await deleteModule(staffActor(actor, requestMeta(request)), courseId, groupId);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
