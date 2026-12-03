import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { publishExam } from "@/lib/exams/service";

/** Publish after the checklist passes. Blocked → 422 with `problems`. */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id } = await ctx.params;
    const result = await publishExam(staffActor(actor, requestMeta(request)), id);
    if (!result.ok) return ok({ ok: false, problems: result.problems, checklist: result.checklist }, undefined, 422);
    const { exam, checklist } = result;
    return ok({ ok: true, problems: [], checklist, status: exam.status, publishedAt: exam.publishedAt?.toISOString() ?? null });
  } catch (e) {
    return handleError(e);
  }
}
