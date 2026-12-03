import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { CoursePatchInput, deleteCourse, updateCourse } from "@/lib/courses/service";
import { staffActor } from "@/lib/courses/actor";

const PatchBody = CoursePatchInput.omit({ externalId: true });

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_READ.key);
    const { id } = await ctx.params;
    const course = await prisma.course.findFirst({
      where: { id, tenantId: actor.tenantId },
      include: {
        lessons: { orderBy: { sortOrder: "asc" } },
        _count: { select: { enrollments: true } },
      },
    });
    if (!course) throw new DomainError(404, "not_found", "Course not found.");
    return ok({ course });
  } catch (e) {
    return handleError(e);
  }
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id } = await ctx.params;
    const body = PatchBody.parse(await request.json());
    const course = await updateCourse(staffActor(actor, requestMeta(request)), id, body);
    return ok({ course });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id } = await ctx.params;
    await deleteCourse(staffActor(actor, requestMeta(request)), id);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
