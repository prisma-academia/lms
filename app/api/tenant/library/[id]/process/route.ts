import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { enqueueMediaJob, jobKindFor, mediaProcessingEnabled } from "@/lib/media/jobs";
import { resolveMediaKind } from "@/lib/media/kind";

/**
 * Staff action: (re)process an item — "Retry" after a failure, or "Prepare for
 * streaming" for one uploaded before the pipeline existed. Supersedes any job
 * already queued or running for the item.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id } = await ctx.params;

    const item = await prisma.libraryItem.findFirst({
      where: { id, tenantId: actor.tenantId },
      select: { id: true, tenantId: true, mediaKind: true, contentType: true, name: true },
    });
    if (!item) throw new DomainError(404, "not_found", "Library item not found.");

    if (!mediaProcessingEnabled()) {
      throw new DomainError(503, "processing_unavailable", "Video processing isn't set up on this server.");
    }
    // Repair the stored kind first, so a generically-typed video still qualifies.
    const kind = resolveMediaKind(item);
    if (!jobKindFor(kind)) {
      throw new DomainError(400, "not_processable", "Only video and audio files are processed.");
    }
    if (kind !== item.mediaKind) {
      await prisma.libraryItem.update({ where: { id }, data: { mediaKind: kind } });
    }

    await enqueueMediaJob({ ...item, mediaKind: kind });
    return ok({ processingStatus: "QUEUED" });
  } catch (e) {
    return handleError(e);
  }
}
