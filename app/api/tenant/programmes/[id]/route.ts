import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { deleteProgramme, updateProgramme } from "@/lib/programmes/service";

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_PROGRAMMES_READ.key);
    const { id } = await ctx.params;
    const programme = await prisma.programme.findFirst({
      where: { id, tenantId: actor.tenantId },
      include: {
        courses: {
          orderBy: { sortOrder: "asc" },
          include: { course: { select: { id: true, title: true, slug: true, status: true } } },
        },
      },
    });
    if (!programme) throw new DomainError(404, "not_found", "Programme not found.");
    return ok({ programme });
  } catch (e) {
    return handleError(e);
  }
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_PROGRAMMES_WRITE.key);
    const { id } = await ctx.params;
    const programme = await updateProgramme(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ programme });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_PROGRAMMES_WRITE.key);
    const { id } = await ctx.params;
    await deleteProgramme(staffActor(actor, requestMeta(request)), id);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
