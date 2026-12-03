import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { deleteLesson, updateLesson } from "@/lib/courses/service";
import { staffActor } from "@/lib/courses/actor";

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string; lessonId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id: courseId, lessonId } = await ctx.params;
    const lesson = await updateLesson(staffActor(actor, requestMeta(request)), courseId, lessonId, await request.json());
    return ok({ lesson });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string; lessonId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id: courseId, lessonId } = await ctx.params;
    await deleteLesson(staffActor(actor, requestMeta(request)), courseId, lessonId);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
