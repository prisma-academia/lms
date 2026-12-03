import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { setProgrammeCourses } from "@/lib/programmes/service";

/** Replace the full set of courses in a programme. */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_PROGRAMMES_WRITE.key);
    const { id } = await ctx.params;
    const count = await setProgrammeCourses(staffActor(actor, requestMeta(request)), id, await request.json());
    return ok({ count });
  } catch (e) {
    return handleError(e);
  }
}
