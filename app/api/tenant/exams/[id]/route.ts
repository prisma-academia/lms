import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { DomainError, handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { examDetail } from "@/lib/exams/admin";
import { deleteExam, updateExam } from "@/lib/exams/service";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_request: Request, ctx: Ctx) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_READ.key);
    const { id } = await ctx.params;
    const exam = await examDetail(actor.tenantId, id);
    if (!exam) throw new DomainError(404, "not_found", "Exam not found.");
    return ok({ exam });
  } catch (e) {
    return handleError(e);
  }
}

/** Settings can change at any time; the paper has its own routes, which lock once sat. */
export async function PATCH(request: Request, ctx: Ctx) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id } = await ctx.params;
    const exam = await updateExam(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ exam: { id: exam.id, updatedAt: exam.updatedAt.toISOString() } });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: Ctx) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id } = await ctx.params;
    await deleteExam(staffActor(actor, requestMeta(request)), id);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
