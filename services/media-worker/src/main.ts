import { mkdir, rm, statfs, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, AppApi, JOB_KINDS, type ClaimedJob } from "./api.ts";
import { ConfigError, loadConfig, type Config } from "./env.ts";
import { isAbortError, JobError } from "./errors.ts";
import { audioJobResult, probeAudio } from "./jobs/audio-probe.ts";
import { ingestUrl, type IngestResult } from "./jobs/ingest-url.ts";
import { processVideo, videoJobResult, type JobResult } from "./jobs/video-hls.ts";
import { log } from "./log.ts";
import { Storage } from "./s3.ts";

/**
 * The worker loop (docs/media-pipeline.md):
 *
 *   claim → download source → process locally → upload → complete | fail
 *
 * except INGEST_URL, which streams a remote URL straight into the bucket
 *
 * with a heartbeat every 20 s that also carries progress. Up to
 * WORKER_CONCURRENCY jobs run at once. The worker holds no state between jobs:
 * every job's files live in WORK_DIR/<jobId> and are removed when it ends.
 */

const HEARTBEAT_MS = 20_000;
/** A progress jump of this many points sends a heartbeat early… */
const PROGRESS_STEP = 5;
/** …but never more often than this. */
const PROGRESS_MIN_INTERVAL_MS = 3_000;
const MAX_CLAIM_BACKOFF_MS = 60_000;
/** SIGTERM to exit. Docker's default stop timeout is 10 s. */
const SHUTDOWN_DEADLINE_MS = 8_000;
const ALIVE_FILE = ".alive";

type AbortReason = "lease_lost" | "shutdown";

type Running = {
  job: ClaimedJob;
  controller: AbortController;
  reason: AbortReason | null;
  done: Promise<void>;
};

let cfg: Config;
try {
  cfg = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    log("error", "config_invalid", { problems: err.problems });
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  throw err;
}

const api = new AppApi({ appUrl: cfg.appUrl, token: cfg.token, workerId: cfg.workerId });
const storage = new Storage(cfg.s3);
const running = new Map<string, Running>();
const shutdown = new AbortController();
let exiting = false;

const jitter = (ms: number) => Math.round(ms * (0.8 + Math.random() * 0.4));

function abortWith(r: Running, reason: AbortReason): void {
  if (r.reason) return;
  r.reason = reason;
  const err = new Error(reason === "lease_lost" ? "Lease lost" : "Worker shutting down");
  err.name = "AbortError";
  r.controller.abort(err);
}

/** Staff see this text. Input errors say what is wrong; the rest stay generic. */
function describeFailure(err: unknown): { message: string; retryable: boolean } {
  if (err instanceof JobError) return { message: err.message, retryable: err.retryable };
  const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } };
  if (e && typeof e === "object" && "$metadata" in e) {
    // An S3 service error has an HTTP status; a connection failure does not.
    if (!e.$metadata?.httpStatusCode) return { message: "Could not reach media storage. It will be retried.", retryable: true };
    return { message: `Media storage error (${e.name ?? "unknown"}). It will be retried.`, retryable: true };
  }
  if (e?.code === "ENOSPC") return { message: "The worker ran out of disk space.", retryable: true };
  return { message: "Processing failed unexpectedly on the worker.", retryable: true };
}

async function ensureDiskSpace(dir: string, job: ClaimedJob): Promise<void> {
  const size = Math.max(0, job.source.sizeBytes);
  // HLS output is at most about the size of the source; ×3 leaves room for the
  // source, the renditions and ffmpeg's temp files. Audio keeps only the source.
  const needed = job.kind === "VIDEO_HLS" ? size * 3 + 500 * 1024 * 1024 : size + 100 * 1024 * 1024;
  const fsStats = await statfs(dir);
  const free = Number(fsStats.bavail) * Number(fsStats.bsize);
  if (free < needed) {
    throw new JobError("The worker does not have enough free disk space for this file. It will be retried.", {
      retryable: true,
      detail: `free=${free} needed=${needed}`,
    });
  }
}

function sourceExtension(key: string): string {
  const ext = path.extname(key).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

async function runJob(r: Running): Promise<void> {
  const { job, controller } = r;
  const signal = controller.signal;
  const ctx = { jobId: job.id, kind: job.kind, attempt: job.attempt, itemId: job.itemId };
  const dir = path.join(cfg.workDir, job.id);
  const written = new Set<string>();
  const started = Date.now();

  // ---- heartbeat -----------------------------------------------------------
  let progress = 0;
  let sentProgress = 0;
  let lastBeatAt = Date.now();
  let beating: Promise<void> | null = null;

  const beat = (): Promise<void> => {
    if (beating) return beating;
    if (r.reason) return Promise.resolve();
    const pct = progress;
    lastBeatAt = Date.now();
    beating = (async () => {
      try {
        const outcome = await api.heartbeat(job.id, pct, shutdown.signal);
        if (outcome === "lost") {
          log("warn", "lease_lost", { ...ctx, progress: pct });
          abortWith(r, "lease_lost");
        } else {
          sentProgress = pct;
          log("debug", "heartbeat", { ...ctx, progress: pct });
        }
      } catch (err) {
        if (!isAbortError(err)) log("warn", "heartbeat_failed", { ...ctx, err });
      } finally {
        beating = null;
      }
    })();
    return beating;
  };
  // Every 20 s since the last beat of either kind (progress beats count too).
  const timer = setInterval(() => {
    if (Date.now() - lastBeatAt >= HEARTBEAT_MS - 500) void beat();
  }, 2_000);

  const setProgress = (fraction: number) => {
    const pct = Math.max(0, Math.min(100, Math.floor(fraction * 100)));
    if (pct <= progress) return;
    progress = pct;
    if (progress - sentProgress >= PROGRESS_STEP && Date.now() - lastBeatAt >= PROGRESS_MIN_INTERVAL_MS) void beat();
  };

  const cleanupUploads = async () => {
    if (written.size === 0) return;
    try {
      const n = await storage.deleteKeys([...written]);
      log("info", "partial_output_deleted", { ...ctx, keys: written.size, deleted: n });
    } catch (err) {
      log("warn", "partial_output_delete_failed", { ...ctx, err });
    }
  };

  try {
    let result: JobResult | IngestResult;
    if (job.kind === "INGEST_URL") {
      // Streams straight into the bucket: no work directory, no disk.
      if (!job.ingest) throw new JobError("The import job has no source URL.", { retryable: false });
      result = await ingestUrl(job.ingest, storage, { signal, onProgress: (f) => setProgress(f) });
    } else {
      await mkdir(dir, { recursive: true });
      await ensureDiskSpace(dir, job);

      // ---- download ------------------------------------------------------------
      const source = path.join(dir, `source${sourceExtension(job.source.key)}`);
      const t0 = Date.now();
      const bytes = await storage.downloadToFile(job.source.key, source, signal);
      log("info", "source_downloaded", { ...ctx, key: job.source.key, bytes, ms: Date.now() - t0 });

      // ---- process + upload ------------------------------------------------------
      if (job.kind === "VIDEO_HLS") {
        const out = path.join(dir, "out");
        const local = await processVideo(source, out, {
          ladder: job.ladder,
          signal,
          threads: cfg.ffmpegThreads,
          onProgress: (f) => setProgress(f * 0.9),
        });
        log("info", "video_encoded", {
          ...ctx,
          durationSeconds: local.durationSeconds,
          width: local.width,
          height: local.height,
          rotation: local.rotation,
          renditions: local.renditions.map((x) => `${x.name}:${x.width}x${x.height}`),
          ms: Date.now() - t0,
        });
        log("debug", "ffmpeg_args", { ...ctx, args: local.ffmpegArgs });

        const t1 = Date.now();
        const derivedBytes = await storage.uploadDir(out, job.outputPrefix, {
          signal,
          concurrency: 8,
          onKey: (k) => written.add(k),
          onProgress: (done, total) => setProgress(0.9 + 0.1 * (total ? done / total : 1)),
        });
        log("info", "output_uploaded", { ...ctx, objects: written.size, bytes: derivedBytes, ms: Date.now() - t1 });
        result = videoJobResult(local, job.outputPrefix, derivedBytes);
      } else {
        const local = await probeAudio(source, { signal, onProgress: (f) => setProgress(f * 0.95) });
        result = audioJobResult(local);
      }
    }

    // ---- report ------------------------------------------------------------------
    clearInterval(timer);
    await beating;
    signal.throwIfAborted();

    // No shutdown signal here: a SIGTERM that lands mid-call lets it finish
    // (the shutdown deadline still bounds it) rather than throw the work away.
    const outcome = await api.complete(job.id, result);
    if (outcome === "lost") {
      log("warn", "complete_rejected_lease_lost", ctx);
      await cleanupUploads();
      return;
    }
    log("info", "job_succeeded", {
      ...ctx,
      ms: Date.now() - started,
      ...("sizeBytes" in result
        ? { sizeBytes: result.sizeBytes, contentType: result.contentType }
        : { durationSeconds: result.durationSeconds, renditions: result.renditions.length, derivedBytes: result.derivedBytes }),
    });
  } catch (err) {
    clearInterval(timer);
    await beating;

    if (r.reason === "lease_lost") {
      log("warn", "job_abandoned", { ...ctx, reason: "lease_lost" });
      await cleanupUploads();
      return;
    }
    if (r.reason === "shutdown") {
      await reportFailure(job, ctx, "Worker shutting down", true, AbortSignal.timeout(4_000), [500, 1000]);
      return;
    }

    // complete() itself refused the result (400): a worker bug, not the file's fault to retry forever.
    if (err instanceof ApiError && !err.transient && err.status === 400) {
      log("error", "complete_rejected_invalid", { ...ctx, err });
      await cleanupUploads();
      await reportFailure(job, ctx, "Processing produced a result the app rejected.", false);
      return;
    }
    if (err instanceof ApiError) {
      // complete() could not be delivered at all. The lease will lapse and the
      // job be retried; the objects stay and are overwritten by the next attempt.
      log("error", "complete_undeliverable", { ...ctx, err });
      return;
    }

    const { message, retryable } = describeFailure(err);
    log(retryable ? "warn" : "info", "job_failed", {
      ...ctx,
      retryable,
      error: message,
      detail: err instanceof JobError ? err.detail?.slice(-1500) : undefined,
      err,
      ms: Date.now() - started,
    });
    await reportFailure(job, ctx, message, retryable);
  } finally {
    clearInterval(timer);
    await rm(dir, { recursive: true, force: true }).catch((err: unknown) =>
      log("warn", "work_dir_cleanup_failed", { ...ctx, dir, err })
    );
  }
}

async function reportFailure(
  job: ClaimedJob,
  ctx: Record<string, unknown>,
  message: string,
  retryable: boolean,
  signal?: AbortSignal,
  delaysMs?: number[]
): Promise<void> {
  try {
    const res = await api.fail(job.id, message, retryable, signal, delaysMs);
    if (res.status === "lost") log("warn", "fail_rejected_lease_lost", ctx);
    else log("info", "failure_reported", { ...ctx, retryable, willRetry: res.willRetry, nextAttemptAt: res.nextAttemptAt });
  } catch (err) {
    log("error", "failure_report_failed", { ...ctx, err });
  }
}

function startJob(job: ClaimedJob): void {
  const r: Running = { job, controller: new AbortController(), reason: null, done: Promise.resolve() };
  running.set(job.id, r);
  log("info", "job_claimed", {
    jobId: job.id,
    kind: job.kind,
    attempt: job.attempt,
    itemId: job.itemId,
    tenantId: job.tenantId,
    sourceKey: job.source.key,
    sizeBytes: job.source.sizeBytes,
    running: running.size,
  });
  r.done = runJob(r)
    .catch((err: unknown) => log("error", "job_crashed", { jobId: job.id, err }))
    .finally(() => running.delete(job.id));
}

async function touchAlive(): Promise<void> {
  const file = path.join(cfg.workDir, ALIVE_FILE);
  const now = new Date();
  try {
    await utimes(file, now, now);
  } catch {
    await writeFile(file, "").catch(() => {});
  }
}

async function loop(): Promise<void> {
  let backoff = 0;
  let unreachableSince: number | null = null;

  while (!shutdown.signal.aborted) {
    if (running.size >= cfg.concurrency) {
      await Promise.race([...running.values()].map((r) => r.done));
      continue;
    }

    let job: ClaimedJob | null;
    try {
      job = await api.claim(JOB_KINDS, shutdown.signal);
      if (unreachableSince !== null) {
        log("info", "app_reachable_again", { downForMs: Date.now() - unreachableSince });
        unreachableSince = null;
      }
      backoff = 0;
    } catch (err) {
      if (shutdown.signal.aborted) break;
      unreachableSince ??= Date.now();
      backoff = Math.min(MAX_CLAIM_BACKOFF_MS, backoff ? backoff * 2 : cfg.pollMs);
      const retryInMs = jitter(backoff);
      log(err instanceof ApiError && !err.transient ? "error" : "warn", "claim_failed", { err, retryInMs });
      await sleep(retryInMs, undefined, { signal: shutdown.signal }).catch(() => {});
      continue;
    }

    if (!job) {
      await sleep(jitter(cfg.pollMs), undefined, { signal: shutdown.signal }).catch(() => {});
      continue;
    }
    if (shutdown.signal.aborted) {
      // Claimed in the same instant SIGTERM arrived: hand it straight back.
      const ctx = { jobId: job.id, kind: job.kind, attempt: job.attempt };
      await reportFailure(job, ctx, "Worker shutting down", true, AbortSignal.timeout(4_000), [500]);
      break;
    }
    // A free slot claims again straight away: there may be more due.
    startJob(job);
  }
}

function onSignal(sig: NodeJS.Signals): void {
  if (exiting) {
    log("warn", "forced_exit", { signal: sig });
    process.exit(1);
  }
  exiting = true;
  log("info", "shutdown_started", { signal: sig, running: running.size });
  shutdown.abort();
  for (const r of running.values()) abortWith(r, "shutdown");

  setTimeout(() => {
    log("warn", "shutdown_deadline_exceeded", { running: running.size });
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS).unref();
}

async function main(): Promise<void> {
  await mkdir(cfg.workDir, { recursive: true });
  log("info", "worker_started", {
    workerId: cfg.workerId,
    appUrl: cfg.appUrl,
    bucket: cfg.s3.bucket,
    s3Endpoint: cfg.s3.endpoint ?? "aws",
    concurrency: cfg.concurrency,
    pollMs: cfg.pollMs,
    workDir: cfg.workDir,
    ffmpegThreads: cfg.ffmpegThreads,
    node: process.version,
  });

  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  await touchAlive();
  const alive = setInterval(() => void touchAlive(), 15_000);

  await loop();

  await Promise.allSettled([...running.values()].map((r) => r.done));
  clearInterval(alive);
  log("info", "worker_stopped", {});
  process.exit(0);
}

main().catch((err: unknown) => {
  log("error", "worker_crashed", { err });
  process.exit(1);
});
