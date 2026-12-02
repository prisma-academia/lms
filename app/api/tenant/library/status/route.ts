import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { s3Configured } from "@/lib/storage/s3";
import { thumbUrlFor } from "@/lib/media/thumb-url";

export const dynamic = "force-dynamic";

/**
 * Processing state for a handful of items: `?ids=a,b,c`. The library polls
 * this every few seconds while anything is queued or processing, instead of
 * re-fetching (and re-rendering) the whole page of items.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_READ.key);
    const ids = (new URL(request.url).searchParams.get("ids") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);
    if (ids.length === 0) return ok({ items: [] });

    const rows = await prisma.libraryItem.findMany({
      where: { id: { in: ids }, tenantId: actor.tenantId },
      select: {
        id: true,
        processingStatus: true,
        processingProgress: true,
        processingError: true,
        processedAt: true,
        durationSeconds: true,
        width: true,
        height: true,
      },
    });
    return ok({
      items: rows.map(({ processedAt, ...r }) => ({
        ...r,
        thumbUrl: s3Configured() ? thumbUrlFor(r.id, processedAt) : null,
      })),
    });
  } catch (e) {
    return handleError(e);
  }
}
