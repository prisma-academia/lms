import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { parsePagination, buildPageMeta } from "@/lib/api/pagination";
import { requestMeta } from "@/lib/auth/audit";
import { createCourse, CourseCreateInput } from "@/lib/courses/service";
import { staffActor } from "@/lib/courses/actor";

export async function GET(request: Request) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_READ.key);
    const url = new URL(request.url);
    const { cursor, take } = parsePagination(url.searchParams);
    const status = url.searchParams.get("status");
    const rows = await prisma.course.findMany({
      where: {
        tenantId: actor.tenantId,
        ...(status ? { status: status as "DRAFT" | "PUBLISHED" | "ARCHIVED" } : {}),
      },
      orderBy: { updatedAt: "desc" },
      take,
      include: { _count: { select: { lessons: true, enrollments: true } } },
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    return ok(rows, buildPageMeta(rows, take));
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_COURSES_WRITE.key);
    const body = CourseCreateInput.omit({ visibility: true, externalId: true }).parse(await request.json());
    const course = await createCourse(staffActor(actor, requestMeta(request)), body);
    return ok({ course }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
