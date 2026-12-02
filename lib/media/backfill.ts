import { rawPrisma } from "@/lib/db/raw-client";
import { runWithContext } from "@/lib/db/tenant-context";
import { enqueueMediaJob, mediaProcessingEnabled } from "@/lib/media/jobs";
import { logger } from "@/lib/logger";

/**
 * Queue processing for library video/audio that has none yet — items uploaded
 * before the media pipeline existed (`processingStatus = NONE`), and with
 * `retryFailed` also those that FAILED. Idempotent: an item already QUEUED,
 * PROCESSING or READY is skipped. `npm run media:backfill`.
 */
export async function backfillMedia(opts: { retryFailed?: boolean; limit?: number } = {}): Promise<{
  queued: number;
  skipped: number;
}> {
  if (!mediaProcessingEnabled()) {
    throw new Error("Media processing is off: set MEDIA_WORKER_TOKEN (and leave MEDIA_PROCESSING_ENABLED unset).");
  }
  const statuses = opts.retryFailed ? (["NONE", "FAILED"] as const) : (["NONE"] as const);
  const items = await rawPrisma.libraryItem.findMany({
    where: { mediaKind: { in: ["VIDEO", "AUDIO"] }, processingStatus: { in: [...statuses] } },
    select: { id: true, tenantId: true, mediaKind: true },
    orderBy: { createdAt: "desc" },
    take: opts.limit ?? 10_000,
  });

  let queued = 0;
  let skipped = 0;
  for (const item of items) {
    try {
      const ok = await runWithContext({ mode: "tenant-admin", tenantId: item.tenantId }, () => enqueueMediaJob(item));
      if (ok) queued++;
      else skipped++;
    } catch (err) {
      skipped++;
      logger.error({ err, itemId: item.id }, "media_backfill_enqueue_failed");
    }
  }
  return { queued, skipped };
}
