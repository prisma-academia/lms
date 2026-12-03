import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { createExamSection } from "@/lib/exams/service";

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_EXAMS_WRITE.key);
    const { id } = await ctx.params;
    const input = await request.json().catch(() => ({}));
    const section = await createExamSection(staffActor(actor, requestMeta(request)), id, input);
    return ok(
      {
        section: {
          id: section.id,
          title: section.title,
          instructions: section.instructions,
          sortOrder: section.sortOrder,
          timeLimitMin: section.timeLimitMin,
          shuffle: section.shuffle,
          pools: [],
          items: [],
        },
      },
      undefined,
      201
    );
  } catch (e) {
    return handleError(e);
  }
}
