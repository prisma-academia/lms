import { prisma } from "@/lib/db/client";
import { rawPrisma } from "@/lib/db/raw-client";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { recordStorageDelta } from "@/lib/storage/quota";
import type { MediaJobKind, MediaKind } from "@/lib/generated/prisma/enums";

/**
 * The app half of the media pipeline (docs/media-pipeline.md).
 *
 * The media-worker service is stateless: it claims a job here, heartbeats while
 * ffmpeg runs, and reports a result. Everything durable — the job row, the
 * item's processing state, quota — is written by this module, so the worker
 * never needs database access and any number of replicas can poll.
 *
 * Claiming is an optimistic lease, the same shape as WebhookDelivery: pick a due
 * row, then `updateMany` it guarded on the state it was read in. Exactly one
 * caller sees `count === 1`. A worker that dies simply stops heartbeating; its
 * lease lapses and the next claim takes the job over (counting an attempt, so a
 * file that crashes the worker every time ends FAILED instead of looping).
 */

export const LEASE_SECONDS = 120;
/** Delay before attempt n+1 after n failures. Length bounds nothing; maxAttempts does. */
export const RETRY_DELAYS_MS = [60_000, 10 * 60_000, 60 * 60_000];
/** Target short-side heights. Never upscaled — see the worker. */
export const LADDER = [720, 480, 360];

export const JOB_KINDS: readonly MediaJobKind[] = ["VIDEO_HLS", "AUDIO_PROBE"];

export function mediaProcessingEnabled(): boolean {
  return Boolean(env.MEDIA_WORKER_TOKEN) && env.MEDIA_PROCESSING_ENABLED !== false;
}

export function jobKindFor(kind: MediaKind | string): MediaJobKind | null {
  if (kind === "VIDEO") return "VIDEO_HLS";
  if (kind === "AUDIO") return "AUDIO_PROBE";
  return null;
}

/** Everything the worker writes for an item lives under this prefix. */
export function outputPrefixFor(tenantId: string, itemId: string): string {
  return `tenants/${tenantId}/library/${itemId}/`;
}

function retryDelayMs(attemptsMade: number): number {
  return RETRY_DELAYS_MS[Math.min(attemptsMade, RETRY_DELAYS_MS.length) - 1] ?? RETRY_DELAYS_MS[0];
}

/** Errors are shown to staff; keep them short and free of worker internals. */
function clip(message: string, max = 500): string {
  const s = message.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---------------------------------------------------------------------------
// Enqueue (tenant context — called from staff routes)
// ---------------------------------------------------------------------------

/**
 * Queue processing for an item, superseding any job already queued or running
 * for it (a running worker learns on its next heartbeat and stops). Returns
 * false when the item's kind is never processed or processing is switched off;
 * the item then simply plays progressively.
 */
export async function enqueueMediaJob(item: {
  id: string;
  tenantId: string;
  mediaKind: MediaKind | string;
}): Promise<boolean> {
  const kind = jobKindFor(item.mediaKind);
  if (!kind || !mediaProcessingEnabled()) return false;

  const now = new Date();
  await prisma.mediaJob.updateMany({
    where: { itemId: item.id, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED", finishedAt: now, lockedUntil: null },
  });
  await prisma.mediaJob.create({
    data: { tenantId: item.tenantId, itemId: item.id, kind, nextAttemptAt: now },
  });
  await prisma.libraryItem.update({
    where: { id: item.id },
    data: { processingStatus: "QUEUED", processingProgress: null, processingError: null },
  });
  return true;
}

/** Stop any pending work for an item (it is being deleted). */
export async function cancelMediaJobs(itemId: string): Promise<void> {
  await prisma.mediaJob.updateMany({
    where: { itemId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED", finishedAt: new Date(), lockedUntil: null },
  });
}

// ---------------------------------------------------------------------------
// Worker side (no tenant context — rawPrisma, authenticated by worker token)
// ---------------------------------------------------------------------------

export type ClaimedJob = {
  id: string;
  kind: MediaJobKind;
  attempt: number;
  leaseSeconds: number;
  tenantId: string;
  itemId: string;
  source: { key: string; contentType: string; sizeBytes: number };
  outputPrefix: string;
  ladder: number[];
};

function claimableWhere(now: Date, kinds: readonly MediaJobKind[]) {
  return {
    kind: { in: [...kinds] },
    OR: [
      { status: "QUEUED" as const, nextAttemptAt: { lte: now } },
      // A RUNNING job whose worker stopped heartbeating.
      { status: "RUNNING" as const, lockedUntil: { lt: now } },
    ],
  };
}

export async function claimNextJob(workerId: string, kinds: readonly MediaJobKind[]): Promise<ClaimedJob | null> {
  const wanted = kinds.filter((k) => JOB_KINDS.includes(k));
  if (wanted.length === 0) return null;

  // A few rounds: candidates can be taken by another replica between the read
  // and the guarded update, and a reclaimed job can turn out to be exhausted.
  for (let round = 0; round < 4; round++) {
    const now = new Date();
    const candidates = await rawPrisma.mediaJob.findMany({
      where: claimableWhere(now, wanted),
      orderBy: { nextAttemptAt: "asc" },
      take: 5,
      select: { id: true },
    });
    if (candidates.length === 0) return null;

    for (const c of candidates) {
      const leaseUntil = new Date(Date.now() + LEASE_SECONDS * 1000);
      const won = await rawPrisma.mediaJob.updateMany({
        where: { id: c.id, ...claimableWhere(new Date(), wanted) },
        data: {
          status: "RUNNING",
          lockedUntil: leaseUntil,
          workerId,
          attempt: { increment: 1 },
          startedAt: new Date(),
          progress: 0,
        },
      });
      if (won.count !== 1) continue;

      const job = await rawPrisma.mediaJob.findUnique({
        where: { id: c.id },
        include: { item: { select: { key: true, contentType: true, sizeBytes: true } } },
      });
      if (!job) continue;

      if (job.attempt > job.maxAttempts) {
        // Reclaimed after its worker vanished once too often (a file that
        // crashes or OOMs the worker every time). Stop the loop here.
        await markFailed(job.id, job.itemId, "Processing stopped responding repeatedly. Try a smaller or re-exported file.");
        continue;
      }

      await rawPrisma.libraryItem.update({
        where: { id: job.itemId },
        data: { processingStatus: "PROCESSING", processingProgress: 0, processingError: null },
      });

      return {
        id: job.id,
        kind: job.kind,
        attempt: job.attempt,
        leaseSeconds: LEASE_SECONDS,
        tenantId: job.tenantId,
        itemId: job.itemId,
        source: {
          key: job.item.key,
          contentType: job.item.contentType,
          sizeBytes: Number(job.item.sizeBytes),
        },
        outputPrefix: outputPrefixFor(job.tenantId, job.itemId),
        ladder: LADDER,
      };
    }
  }
  return null;
}

/** False = the worker lost this job and must stop. */
export async function heartbeatJob(id: string, workerId: string, progress: number | null): Promise<boolean> {
  const pct = progress == null ? null : Math.max(0, Math.min(100, Math.round(progress)));
  const res = await rawPrisma.mediaJob.updateMany({
    where: { id, workerId, status: "RUNNING" },
    data: {
      lockedUntil: new Date(Date.now() + LEASE_SECONDS * 1000),
      ...(pct != null ? { progress: pct } : {}),
    },
  });
  if (res.count !== 1) return false;
  if (pct != null) {
    const job = await rawPrisma.mediaJob.findUnique({ where: { id }, select: { itemId: true } });
    if (job) {
      await rawPrisma.libraryItem
        .updateMany({ where: { id: job.itemId, processingStatus: "PROCESSING" }, data: { processingProgress: pct } })
        .catch(() => {});
    }
  }
  return true;
}

export type JobResult = {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  posterKey: string | null;
  hlsMasterKey: string | null;
  renditions: { name: string; width: number; height: number; bandwidth: number; playlistKey: string }[];
  derivedBytes: number;
  peaks?: number[] | null;
};

/** False = the job was not this worker's to complete (lost lease, cancelled, item gone). */
export async function completeJob(id: string, workerId: string, result: JobResult): Promise<boolean> {
  const job = await rawPrisma.mediaJob.findUnique({
    where: { id },
    include: { item: { select: { id: true, tenantId: true, derivedBytes: true } } },
  });
  if (!job || job.status !== "RUNNING" || job.workerId !== workerId) return false;

  // Keys must stay inside this item's prefix: the worker is trusted, but a bug
  // there must not be able to point an item at another tenant's objects.
  const prefix = outputPrefixFor(job.tenantId, job.itemId);
  const inPrefix = (k: string | null) => k == null || k.startsWith(prefix);
  if (!inPrefix(result.posterKey) || !inPrefix(result.hlsMasterKey) || !result.renditions.every((r) => inPrefix(r.playlistKey))) {
    await markFailed(id, job.itemId, "Processing produced files outside the item's folder.");
    return true;
  }

  const won = await rawPrisma.mediaJob.updateMany({
    where: { id, workerId, status: "RUNNING" },
    data: { status: "SUCCEEDED", finishedAt: new Date(), lockedUntil: null, progress: 100, lastError: null },
  });
  if (won.count !== 1) return false;

  const derived = BigInt(Math.max(0, Math.round(result.derivedBytes)));
  const duration = result.durationSeconds != null && result.durationSeconds > 0 ? Math.round(result.durationSeconds) : null;

  await rawPrisma.libraryItem.update({
    where: { id: job.itemId },
    data: {
      processingStatus: "READY",
      processingProgress: null,
      processingError: null,
      processedAt: new Date(),
      durationSeconds: duration,
      width: result.width,
      height: result.height,
      posterKey: result.posterKey,
      hlsMasterKey: result.hlsMasterKey,
      renditionsJson: result.renditions.length ? result.renditions : undefined,
      derivedBytes: derived,
      ...(result.peaks && result.peaks.length ? { peaksJson: result.peaks } : {}),
    },
  });

  // Re-processing overwrites the same keys, so quota moves by the difference.
  const delta = derived - job.item.derivedBytes;
  if (delta !== BigInt(0)) {
    await recordStorageDelta(job.tenantId, delta).catch((err) =>
      logger.error({ err, jobId: id }, "media_job_quota_delta_failed")
    );
  }

  // Lessons that point at this item and never had a length typed in get one,
  // so the dwell clock and the course outline reflect the real video.
  if (duration) {
    await rawPrisma.lesson
      .updateMany({
        where: { libraryItemId: job.itemId, durationMin: null },
        data: { durationMin: Math.max(1, Math.round(duration / 60)) },
      })
      .catch(() => {});
  }
  return true;
}

export async function failJob(
  id: string,
  workerId: string,
  error: string,
  retryable: boolean
): Promise<{ accepted: boolean; willRetry: boolean; nextAttemptAt: Date | null }> {
  const job = await rawPrisma.mediaJob.findUnique({ where: { id } });
  if (!job || job.status !== "RUNNING" || job.workerId !== workerId) {
    return { accepted: false, willRetry: false, nextAttemptAt: null };
  }

  if (retryable && job.attempt < job.maxAttempts) {
    const nextAttemptAt = new Date(Date.now() + retryDelayMs(job.attempt));
    const won = await rawPrisma.mediaJob.updateMany({
      where: { id, workerId, status: "RUNNING" },
      data: { status: "QUEUED", nextAttemptAt, lockedUntil: null, workerId: null, lastError: clip(error) },
    });
    if (won.count !== 1) return { accepted: false, willRetry: false, nextAttemptAt: null };
    await rawPrisma.libraryItem
      .updateMany({ where: { id: job.itemId }, data: { processingStatus: "QUEUED", processingProgress: null } })
      .catch(() => {});
    return { accepted: true, willRetry: true, nextAttemptAt };
  }

  await markFailed(id, job.itemId, error);
  return { accepted: true, willRetry: false, nextAttemptAt: null };
}

async function markFailed(jobId: string, itemId: string, error: string): Promise<void> {
  await rawPrisma.mediaJob.update({
    where: { id: jobId },
    data: { status: "FAILED", finishedAt: new Date(), lockedUntil: null, lastError: clip(error) },
  });
  await rawPrisma.libraryItem
    .updateMany({
      where: { id: itemId },
      data: { processingStatus: "FAILED", processingProgress: null, processingError: clip(error) },
    })
    .catch(() => {});
}
