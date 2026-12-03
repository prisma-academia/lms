import { z } from "zod";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { enrollInProgramme } from "@/lib/programmes/service";

const Body = z.object({ clientId: z.string().min(1) });

/**
 * Manually onboard a learner into a programme: enrolls them into every
 * published course in the programme. Works for private/paid programmes too
 * (staff-driven onboarding, no learner checkout).
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_ENROLLMENTS_WRITE.key);
    const { id } = await ctx.params;
    const { clientId } = Body.parse(await request.json());
    const result = await enrollInProgramme(staffActor(actor, requestMeta(request)), id, clientId, { emailOnRepeat: true });
    return ok({ enrolledCourses: result.enrolledCourses }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
