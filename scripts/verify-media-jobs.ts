/**
 * Media job queue invariants (lib/media/jobs.ts) against the real database.
 *
 * Creates one throwaway library item in the first tenant, drives a job through
 * claim / heartbeat / retry / lease loss / completion / cancellation /
 * exhaustion, and deletes everything it created (quota is restored).
 *
 *   npm run verify:media-jobs
 */
import "dotenv/config";
process.env.MEDIA_WORKER_TOKEN ??= "verify-media-jobs-token-0123456789abcdef";
delete process.env.MEDIA_PROCESSING_ENABLED;

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      got  ${a}\n      want ${e}`}`);
}

async function main() {
  const { rawPrisma } = await import("../lib/db/raw-client");
  const { runWithContext } = await import("../lib/db/tenant-context");
  const jobs = await import("../lib/media/jobs");

  const tenant = await rawPrisma.tenant.findFirst({ select: { id: true, storageUsedBytes: true } });
  if (!tenant) {
    console.log("No tenant in this database; nothing to verify against.");
    return;
  }
  const usedBefore = tenant.storageUsedBytes;
  const rand = Math.random().toString(36).slice(2, 10);
  const item = await rawPrisma.libraryItem.create({
    data: {
      tenantId: tenant.id,
      name: `verify-media-jobs-${rand}.mp4`,
      key: `tenants/${tenant.id}/library/verify-${rand}.mp4`,
      contentType: "video/mp4",
      mediaKind: "VIDEO",
      sizeBytes: BigInt(1000),
    },
  });
  const asTenant = <T>(fn: () => Promise<T>) =>
    runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, fn) as Promise<T>;
  const itemState = () =>
    rawPrisma.libraryItem.findUnique({
      where: { id: item.id },
      select: { processingStatus: true, processingProgress: true, processingError: true, durationSeconds: true, derivedBytes: true },
    });
  const prefix = jobs.outputPrefixFor(tenant.id, item.id);

  try {
    check("a video is queued", await asTenant(() => jobs.enqueueMediaJob(item)), true);
    check("…and the item says so", (await itemState())?.processingStatus, "QUEUED");
    check(
      "a PDF is never queued",
      await asTenant(() => jobs.enqueueMediaJob({ ...item, mediaKind: "PDF" })),
      false
    );

    // Only claim OUR job: other tenants' real jobs may be waiting too.
    const claimMine = async (worker: string) => {
      for (let i = 0; i < 10; i++) {
        const j = await jobs.claimNextJob(worker, ["VIDEO_HLS"]);
        if (!j) return null;
        if (j.itemId === item.id) return j;
        // Not ours: hand it straight back untouched.
        await rawPrisma.mediaJob.update({
          where: { id: j.id },
          data: { status: "QUEUED", lockedUntil: null, workerId: null, attempt: { decrement: 1 } },
        });
        return null;
      }
      return null;
    };

    const j1 = await claimMine("w1");
    check("w1 claims it, attempt 1, with the item's output prefix", [j1?.attempt, j1?.outputPrefix, j1?.ladder], [1, prefix, [720, 480, 360]]);
    check("w2 cannot claim the same job while w1 holds the lease", await claimMine("w2"), null);
    check("item is PROCESSING", (await itemState())?.processingStatus, "PROCESSING");

    check("a stranger's heartbeat is refused", await jobs.heartbeatJob(j1!.id, "w2", 10), false);
    check("the owner's heartbeat extends the lease", await jobs.heartbeatJob(j1!.id, "w1", 40), true);
    check("progress reaches the item", (await itemState())?.processingProgress, 40);

    const f1 = await jobs.failJob(j1!.id, "w1", "S3 timed out", true);
    check("a retryable failure is re-queued for later", [f1.accepted, f1.willRetry, (f1.nextAttemptAt?.getTime() ?? 0) > Date.now()], [true, true, true]);
    check("…and is not claimable before its time", await claimMine("w2"), null);

    await rawPrisma.mediaJob.update({ where: { id: j1!.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    const j2 = await claimMine("w2");
    check("once due, another worker picks it up as attempt 2", j2?.attempt, 2);

    // w2 dies: its lease lapses and w1 takes over.
    await rawPrisma.mediaJob.update({ where: { id: j1!.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const j3 = await claimMine("w1");
    check("a lapsed lease is reclaimed (attempt 3)", j3?.attempt, 3);
    check("the dead worker's heartbeat now gets 'lost'", await jobs.heartbeatJob(j1!.id, "w2", 50), false);
    check(
      "…and so does its completion",
      await jobs.completeJob(j1!.id, "w2", { durationSeconds: 1, width: 1, height: 1, posterKey: null, hlsMasterKey: null, renditions: [], derivedBytes: 0 }),
      false
    );

    const done = await jobs.completeJob(j1!.id, "w1", {
      durationSeconds: 183.4,
      width: 1280,
      height: 720,
      posterKey: `${prefix}poster.jpg`,
      hlsMasterKey: `${prefix}hls/master.m3u8`,
      renditions: [{ name: "720p", width: 1280, height: 720, bandwidth: 3_128_000, playlistKey: `${prefix}hls/720p/index.m3u8` }],
      derivedBytes: 5000,
    });
    const after = await itemState();
    check("the owner completes it: item READY with length and derived bytes", [done, after?.processingStatus, after?.durationSeconds, Number(after?.derivedBytes)], [true, "READY", 183, 5000]);
    const usedAfter = (await rawPrisma.tenant.findUnique({ where: { id: tenant.id }, select: { storageUsedBytes: true } }))!.storageUsedBytes;
    check("quota grew by the derived bytes", Number(usedAfter - usedBefore), 5000);

    // Reprocess, then the item is deleted mid-run: the worker must learn it lost the job.
    await asTenant(() => jobs.enqueueMediaJob(item));
    const j4 = await claimMine("w1");
    await asTenant(() => jobs.cancelMediaJobs(item.id));
    check("cancelling (item deleted / re-queued) makes the next heartbeat 'lost'", await jobs.heartbeatJob(j4!.id, "w1", 10), false);

    // A file that kills the worker every time must end FAILED, not loop.
    await asTenant(() => jobs.enqueueMediaJob(item));
    const j5 = await claimMine("w1");
    await rawPrisma.mediaJob.update({ where: { id: j5!.id }, data: { attempt: 3, lockedUntil: new Date(Date.now() - 1000) } });
    check("a job reclaimed past maxAttempts is not handed out", await claimMine("w2"), null);
    const exhausted = await itemState();
    check("…the item is FAILED with a reason", [exhausted?.processingStatus, !!exhausted?.processingError], ["FAILED", true]);

    // Output outside the item's folder is refused.
    await asTenant(() => jobs.enqueueMediaJob(item));
    const j6 = await claimMine("w1");
    await jobs.completeJob(j6!.id, "w1", {
      durationSeconds: 1,
      width: 1,
      height: 1,
      posterKey: `tenants/someone-else/library/x/poster.jpg`,
      hlsMasterKey: null,
      renditions: [],
      derivedBytes: 1,
    });
    check("a result pointing outside the item's folder fails the job", (await itemState())?.processingStatus, "FAILED");
  } finally {
    await rawPrisma.libraryItem.delete({ where: { id: item.id } }).catch(() => {});
    const now = await rawPrisma.tenant.findUnique({ where: { id: tenant.id }, select: { storageUsedBytes: true } });
    if (now && now.storageUsedBytes !== usedBefore) {
      await rawPrisma.tenant.update({ where: { id: tenant.id }, data: { storageUsedBytes: usedBefore } });
    }
    await rawPrisma.$disconnect();
  }

  if (failed) {
    console.error(`\n${failed} media job check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll media job checks passed (throwaway rows removed).");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
