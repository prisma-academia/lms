import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { findExam, sittingDTOs } from "@/lib/exams/admin";
import { createExamSitting } from "@/lib/exams/service";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_request: Request, ctx: Ctx) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_READ.key);
    const { id } = await ctx.params;
    await findExam(actor.tenantId, id);
    return ok({ sittings: await sittingDTOs(id) });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request, ctx: Ctx) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id } = await ctx.params;
    const sitting = await createExamSitting(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ id: sitting.id }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
