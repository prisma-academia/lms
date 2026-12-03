import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { createLesson } from "@/lib/courses/service";
import { staffActor } from "@/lib/courses/actor";

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_READ.key);
    const { id: courseId } = await ctx.params;
    const lessons = await prisma.lesson.findMany({
      where: { courseId, tenantId: actor.tenantId },
      orderBy: { sortOrder: "asc" },
    });
    return ok({ lessons });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const { id: courseId } = await ctx.params;
    const lesson = await createLesson(staffActor(actor, requestMeta(request)), courseId, await request.json());
    return ok({ lesson }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
