import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { createAssignment } from "@/lib/assignments/service";

export async function GET(request: Request) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_ASSIGNMENTS_READ.key);
    const url = new URL(request.url);
    const courseId = url.searchParams.get("courseId");
    const assignments = await prisma.assignment.findMany({
      where: { tenantId: actor.tenantId, ...(courseId ? { courseId } : {}) },
      orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
      include: {
        course: { select: { id: true, title: true, slug: true } },
        _count: { select: { submissions: true } },
      },
    });
    return ok({ assignments });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_ASSIGNMENTS_WRITE.key);
    const assignment = await createAssignment(staffActor(actor, requestMeta(request)), await request.json());
    return ok({ assignment }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
