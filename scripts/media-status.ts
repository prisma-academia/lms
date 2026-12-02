#!/usr/bin/env tsx
/**
 * Read-only snapshot of the media pipeline: job and item counts by status, the
 * job in progress, and recent failures.
 *
 *   npx tsx scripts/media-status.ts
 */
import "dotenv/config";

async function main() {
  const { rawPrisma } = await import("../lib/db/raw-client");
  const jobs = await rawPrisma.mediaJob.groupBy({ by: ["status"], _count: true });
  const items = await rawPrisma.libraryItem.groupBy({
    by: ["processingStatus"],
    where: { mediaKind: { in: ["VIDEO", "AUDIO"] } },
    _count: true,
  });
  console.log("jobs:", Object.fromEntries(jobs.map((j) => [j.status, j._count])));
  console.log("video/audio items:", Object.fromEntries(items.map((i) => [i.processingStatus, i._count])));

  const running = await rawPrisma.mediaJob.findMany({
    where: { status: "RUNNING" },
    select: {
      kind: true,
      progress: true,
      attempt: true,
      startedAt: true,
      lockedUntil: true,
      item: { select: { name: true, sizeBytes: true, contentType: true } },
    },
  });
  for (const r of running) {
    const mins = r.startedAt ? ((Date.now() - r.startedAt.getTime()) / 60000).toFixed(1) : "?";
    const lease = r.lockedUntil ? Math.round((r.lockedUntil.getTime() - Date.now()) / 1000) : null;
    console.log(
      `running: ${r.kind} ${r.progress ?? 0}% attempt ${r.attempt}, ${mins} min, lease ${lease}s — ${r.item.contentType} ${(Number(r.item.sizeBytes) / 1e6).toFixed(1)} MB`
    );
  }

  const failed = await rawPrisma.mediaJob.findMany({
    where: { status: { in: ["FAILED"] } },
    orderBy: { finishedAt: "desc" },
    take: 5,
    select: { lastError: true, item: { select: { contentType: true } } },
  });
  for (const f of failed) console.log(`failed: ${f.item.contentType} — ${f.lastError}`);
  const retrying = await rawPrisma.mediaJob.count({ where: { status: "QUEUED", attempt: { gt: 0 } } });
  if (retrying) console.log(`waiting to retry: ${retrying}`);
  await rawPrisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
