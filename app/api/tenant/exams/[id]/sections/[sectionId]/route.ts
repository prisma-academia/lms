import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { assertBanksAccessible } from "@/lib/exams/admin";
import { deleteExamSection, updateExamSection } from "@/lib/exams/service";

type Ctx = { params: Promise<{ id: string; sectionId: string }> };

export async function PATCH(request: Request, ctx: Ctx) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id, sectionId } = await ctx.params;
    const section = await updateExamSection(staffActor(actor, requestMeta(request)), id, sectionId, await request.json(), {
      checkBanks: (bankIds) => assertBanksAccessible(actor, bankIds),
    });
    return ok({ section: { id: section.id } });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: Ctx) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id, sectionId } = await ctx.params;
    await deleteExamSection(staffActor(actor, requestMeta(request)), id, sectionId);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
