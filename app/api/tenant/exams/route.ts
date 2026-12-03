import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { LIVE_ATTEMPT_STATUSES } from "@/lib/exams/admin";
import { createExam } from "@/lib/exams/service";
import type { ExamListRow } from "@/lib/exams/admin-dto";

export async function GET() {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_READ.key);
    const exams = await prisma.exam.findMany({
      where: { tenantId: actor.tenantId },
      orderBy: { createdAt: "desc" },
      take: 500,
      include: {
        course: { select: { title: true } },
        _count: { select: { candidates: true, attempts: true } },
      },
    });
    const live = exams.length
      ? await prisma.examAttempt.groupBy({
          by: ["examId"],
          where: { tenantId: actor.tenantId, examId: { in: exams.map((e) => e.id) }, status: { in: [...LIVE_ATTEMPT_STATUSES] } },
          _count: { _all: true },
        })
      : [];
    const liveBy = new Map(live.map((l) => [l.examId, l._count._all]));
    const rows: ExamListRow[] = exams.map((e) => ({
      id: e.id,
      title: e.title,
      code: e.code,
      status: e.status,
      kind: e.kind,
      durationMin: e.durationMin,
      opensAt: e.opensAt?.toISOString() ?? null,
      closesAt: e.closesAt?.toISOString() ?? null,
      courseTitle: e.course?.title ?? null,
      candidates: e._count.candidates,
      attempts: e._count.attempts,
      live: liveBy.get(e.id) ?? 0,
    }));
    return ok(rows);
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const exam = await createExam(staffActor(actor, requestMeta(request)), await request.json());
    return ok({ id: exam.id }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
