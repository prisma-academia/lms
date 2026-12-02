#!/usr/bin/env tsx
import "dotenv/config";
import { expireTrials, sendTrialReminders } from "@/lib/jobs/billing-jobs";
import { sendEmail } from "@/lib/email/send";
import { autosubmitExpired, examReminders, releaseAfterClose } from "@/lib/jobs/exam-jobs";

async function main() {
  const cmd = process.argv[2] ?? "expire-trials";
  if (cmd === "expire-trials") {
    const n = await expireTrials();
    console.log(`Suspended ${n} expired trial tenant(s).`);
    return;
  }
  if (cmd === "trial-reminders") {
    const n = await sendTrialReminders(async ({ to, subject, html, replyTo, fromName }) => {
      await sendEmail({ to, subject, html, replyTo, fromName });
    });
    console.log(`Sent ${n} trial reminder email(s).`);
    return;
  }
  if (cmd === "exam-autosubmit") {
    const r = await autosubmitExpired();
    console.log(`Auto-submitted ${r.submitted} attempt(s); closed ${r.closed} exam(s).`);
    return;
  }
  if (cmd === "exam-release") {
    console.log(`Released ${await releaseAfterClose()} exam result(s).`);
    return;
  }
  if (cmd === "exam-reminders") {
    console.log(`Sent ${await examReminders()} exam reminder(s).`);
    return;
  }
  if (cmd === "deliver-webhooks") {
    // Every minute: retries and anything the inline first attempt missed.
    const { sweepDueDeliveries } = await import("@/lib/integrations/webhook-delivery");
    const r = await sweepDueDeliveries();
    console.log(`Attempted ${r.attempted} webhook delivery(ies); ${r.succeeded} succeeded.`);
    return;
  }
  if (cmd === "prune-api-logs") {
    const { pruneDeveloperData } = await import("@/lib/jobs/developer-jobs");
    console.log("Pruned:", JSON.stringify(await pruneDeveloperData()));
    return;
  }
  if (cmd === "reconcile-storage") {
    // Hourly: re-measure each academy's usage from the bucket, expire stale
    // upload sessions and abort orphaned multipart uploads.
    const { reconcileStorage } = await import("@/lib/jobs/reconcile-storage");
    console.log("Reconciled storage:", JSON.stringify(await reconcileStorage()));
    return;
  }
  if (cmd === "prune-uploads") {
    const { pruneUploadSessions } = await import("@/lib/jobs/reconcile-storage");
    console.log("Pruned upload sessions:", JSON.stringify(await pruneUploadSessions()));
    return;
  }
  if (cmd === "media-backfill") {
    // One-off after enabling the media-worker; --retry-failed also re-queues FAILED items.
    const { backfillMedia } = await import("@/lib/media/backfill");
    const r = await backfillMedia({ retryFailed: process.argv.includes("--retry-failed") });
    console.log(`Queued ${r.queued} item(s) for processing; skipped ${r.skipped}.`);
    return;
  }
  console.error(`Unknown job: ${cmd}`);
  process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
