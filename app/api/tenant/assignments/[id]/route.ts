import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { deleteAssignment, updateAssignment } from "@/lib/assignments/service";

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_ASSIGNMENTS_READ.key);
    const { id } = await ctx.params;
    const assignment = await prisma.assignment.findFirst({
      where: { id, tenantId: actor.tenantId },
      include: {
        course: { select: { id: true, title: true, slug: true } },
        submissions: {
          orderBy: { submittedAt: "desc" },
          include: {
            client: {
              select: { id: true, email: true, firstName: true, lastName: true },
            },
            grade: true,
          },
        },
      },
    });
    if (!assignment) throw new DomainError(404, "not_found", "Assignment not found.");
    return ok({ assignment });
  } catch (e) {
    return handleError(e);
  }
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_ASSIGNMENTS_WRITE.key);
    const { id } = await ctx.params;
    const assignment = await updateAssignment(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ assignment });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_ASSIGNMENTS_WRITE.key);
    const { id } = await ctx.params;
    await deleteAssignment(staffActor(actor, requestMeta(request)), id);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
