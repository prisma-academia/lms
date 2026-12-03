import { setTimeout as sleep } from "node:timers/promises";
import type { IngestResult } from "./jobs/ingest-url.ts";
import type { JobResult } from "./jobs/video-hls.ts";
import { log } from "./log.ts";

/**
 * Client for the app's internal media API (docs/media-pipeline.md). Every
 * response is the app envelope `{ data, error }`.
 *
 *  - 409 on heartbeat/complete/fail = the lease is gone (lost, or the job was
 *    cancelled). Returned as "lost", never thrown: the caller stops.
 *  - Network errors, timeouts, 5xx, 429 = transient. heartbeat/complete/fail
 *    retry them with a short backoff; claim lets the loop back off.
 *  - Anything else (400, 401, 404) is a configuration or contract problem and
 *    is thrown as a non-transient ApiError.
 */

export type JobKind = "VIDEO_HLS" | "AUDIO_PROBE" | "INGEST_URL";
/** The app must know INGEST_URL before this worker ships (its claim route rejects unknown kinds). */
export const JOB_KINDS: JobKind[] = ["VIDEO_HLS", "AUDIO_PROBE", "INGEST_URL"];

export type ClaimedJob = {
  id: string;
  kind: JobKind;
  attempt: number;
  leaseSeconds: number;
  tenantId: string;
  itemId: string;
  source: { key: string; contentType: string; sizeBytes: number };
  outputPrefix: string;
  ladder: number[];
  /** INGEST_URL only: what to fetch and where to put it (destKey = source.key). */
  ingest: { url: string; destKey: string; contentTypeHint: string; maxBytes: number } | null;
};

export type FailOutcome = { status: "ok"; willRetry: boolean; nextAttemptAt: string | null } | { status: "lost" };

export class ApiError extends Error {
  /** null = no HTTP response at all (DNS, refused, reset, timeout). */
  status: number | null;
  code: string | null;
  transient: boolean;

  constructor(message: string, opts: { status: number | null; code?: string | null; transient: boolean; cause?: unknown }) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code ?? null;
    this.transient = opts.transient;
  }
}

const REQUEST_TIMEOUT_MS = 30_000;

function describeNetworkError(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  if (cause?.code) return cause.code;
  if (cause?.message) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

function hintFor(status: number | null): string | undefined {
  if (status === 401) return "MEDIA_WORKER_TOKEN does not match the app's";
  if (status === 404) return "the app has no MEDIA_WORKER_TOKEN set (its internal media routes answer 404), or APP_URL is wrong";
  if (status === null) return "is the app running and APP_URL reachable from this container?";
  return undefined;
}

export class AppApi {
  #base: string;
  #token: string;
  #workerId: string;

  constructor(cfg: { appUrl: string; token: string; workerId: string }) {
    this.#base = `${cfg.appUrl}/api/internal/media/jobs`;
    this.#token = cfg.token;
    this.#workerId = cfg.workerId;
  }

  /** One POST. Returns `data` from the envelope, or throws ApiError. */
  async #post(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const url = `${this.#base}${path}`;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ workerId: this.#workerId, ...body }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      signal?.throwIfAborted();
      const what = timeout.aborted ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s` : describeNetworkError(err);
      throw new ApiError(`POST ${url} failed: ${what}`, { status: null, transient: true, cause: err });
    }

    const text = await res.text().catch(() => "");
    type Envelope = { data?: unknown; error?: { code?: string; message?: string } | null };
    let envelope: Envelope | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") envelope = parsed as Envelope;
    } catch {
      // Not JSON: a proxy error page, or a 404 from a Next build without the route.
    }

    if (res.ok && envelope && "data" in envelope && !envelope.error) return envelope.data;

    const code = envelope?.error?.code ?? null;
    const detail = envelope?.error?.message ?? (text.replace(/\s+/g, " ").trim().slice(0, 200) || res.statusText);
    const transient = res.status >= 500 || res.status === 429 || res.status === 408 || res.ok;
    throw new ApiError(`POST ${url} answered ${res.status}${code ? ` (${code})` : ""}: ${detail}`, {
      status: res.status,
      code,
      transient,
    });
  }

  /**
   * Retry transient failures after each delay in `delaysMs`. A non-transient
   * error, or the last transient one, is thrown.
   */
  async #retrying<T>(what: string, delaysMs: number[], signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const delay = delaysMs[attempt];
        if (!(err instanceof ApiError) || !err.transient || delay === undefined) throw err;
        log("warn", "api_retry", { call: what, attempt: attempt + 1, retryInMs: delay, err });
        await sleep(delay, undefined, { signal });
      }
    }
  }

  /** The next due job, or null. Errors are thrown; the loop owns the backoff. */
  async claim(kinds: JobKind[], signal?: AbortSignal): Promise<ClaimedJob | null> {
    try {
      const data = (await this.#post("/claim", { kinds }, signal)) as { job?: unknown } | null;
      const job = data?.job ?? null;
      return job === null ? null : validateJob(job);
    } catch (err) {
      if (err instanceof ApiError) {
        const hint = hintFor(err.status);
        if (hint) err.message += ` (${hint})`;
      }
      throw err;
    }
  }

  /** Extend the lease. "lost" (409) means stop now and do not report. */
  async heartbeat(id: string, progress: number | null, signal?: AbortSignal): Promise<"ok" | "lost"> {
    return this.#outcome(() =>
      this.#retrying("heartbeat", [1000, 3000], signal, () =>
        this.#post(`/${encodeURIComponent(id)}/heartbeat`, { progress }, signal)
      )
    );
  }

  async complete(id: string, result: JobResult | IngestResult, signal?: AbortSignal): Promise<"ok" | "lost"> {
    // Losing this call means re-encoding the whole file, so be patient (~1.5 min).
    return this.#outcome(() =>
      this.#retrying("complete", [1000, 3000, 8000, 20_000, 60_000], signal, () =>
        this.#post(`/${encodeURIComponent(id)}/complete`, { result }, signal)
      )
    );
  }

  async fail(id: string, error: string, retryable: boolean, signal?: AbortSignal, delaysMs = [1000, 3000, 8000, 20_000]): Promise<FailOutcome> {
    const message = error.replace(/\s+/g, " ").trim().slice(0, 4000) || "Processing failed.";
    try {
      const data = (await this.#retrying("fail", delaysMs, signal, () =>
        this.#post(`/${encodeURIComponent(id)}/fail`, { error: message, retryable }, signal)
      )) as { willRetry?: boolean; nextAttemptAt?: string | null } | null;
      return { status: "ok", willRetry: Boolean(data?.willRetry), nextAttemptAt: data?.nextAttemptAt ?? null };
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return { status: "lost" };
      throw err;
    }
  }

  async #outcome(fn: () => Promise<unknown>): Promise<"ok" | "lost"> {
    try {
      await fn();
      return "ok";
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return "lost";
      throw err;
    }
  }
}

/** The claim response is the app's; check the fields the worker relies on before trusting it. */
function validateJob(raw: unknown): ClaimedJob {
  const j = raw as Partial<ClaimedJob> & {
    source?: Partial<ClaimedJob["source"]>;
    ingest?: Partial<NonNullable<ClaimedJob["ingest"]>> | null;
  };
  const problems: string[] = [];
  if (typeof j?.id !== "string" || !j.id) problems.push("id");
  if (j?.kind !== "VIDEO_HLS" && j?.kind !== "AUDIO_PROBE" && j?.kind !== "INGEST_URL") problems.push("kind");
  if (j?.kind === "INGEST_URL") {
    if (typeof j.ingest?.url !== "string" || !j.ingest.url) problems.push("ingest.url");
    if (typeof j.ingest?.destKey !== "string" || j.ingest.destKey !== j.source?.key) problems.push("ingest.destKey");
  }
  if (typeof j?.source?.key !== "string" || !j.source.key) problems.push("source.key");
  if (typeof j?.outputPrefix !== "string" || !j.outputPrefix.endsWith("/")) problems.push("outputPrefix");
  if (problems.length) {
    throw new ApiError(`Claim returned a malformed job (bad ${problems.join(", ")})`, { status: 200, transient: false });
  }
  return {
    id: j.id!,
    kind: j.kind!,
    attempt: typeof j.attempt === "number" ? j.attempt : 1,
    leaseSeconds: typeof j.leaseSeconds === "number" && j.leaseSeconds > 0 ? j.leaseSeconds : 120,
    tenantId: String(j.tenantId ?? ""),
    itemId: String(j.itemId ?? ""),
    source: {
      key: j.source!.key!,
      contentType: String(j.source!.contentType ?? ""),
      sizeBytes: Number(j.source!.sizeBytes ?? 0) || 0,
    },
    outputPrefix: j.outputPrefix!,
    ladder: Array.isArray(j.ladder) ? j.ladder.filter((n): n is number => typeof n === "number") : [],
    ingest:
      j.kind === "INGEST_URL" && j.ingest
        ? {
            url: j.ingest.url!,
            destKey: j.ingest.destKey!,
            contentTypeHint: String(j.ingest.contentTypeHint ?? ""),
            maxBytes: Number(j.ingest.maxBytes ?? 0) || 0,
          }
        : null,
  };
}
