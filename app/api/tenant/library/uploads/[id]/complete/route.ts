import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { requestMeta } from "@/lib/auth/audit";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { completeUploadSession } from "@/lib/library/service";
import { staffActor } from "@/lib/courses/actor";

/** Commit a finished multipart upload into a library item (lib/library/service.ts). */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id } = await ctx.params;
    const { item, queued, replay } = await completeUploadSession(staffActor(actor, requestMeta(request)), id, await request.json());
    if (replay) return ok({ item: { ...item, sizeBytes: Number(item.sizeBytes), derivedBytes: Number(item.derivedBytes) } });
    return ok(
      {
        item: {
          ...item,
          sizeBytes: Number(item.sizeBytes),
          derivedBytes: Number(item.derivedBytes),
          processingStatus: queued ? "QUEUED" : item.processingStatus,
        },
      },
      undefined,
      201
    );
  } catch (e) {
    return handleError(e);
  }
}
