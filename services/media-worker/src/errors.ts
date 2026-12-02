/**
 * How a failure is reported to the app (docs/media-pipeline.md, "fail").
 *
 * `retryable: false` is for problems with the input itself, which another
 * attempt cannot fix (no video stream, a corrupt file, zero duration). Anything
 * else (S3, network, disk, a killed process, a bug here) is retryable: the app
 * spaces retries out and gives up after maxAttempts anyway.
 *
 * `message` is shown to staff, so it is short and free of worker internals.
 * `detail` (ffmpeg's stderr tail and the like) only goes to the worker's logs.
 */
export class JobError extends Error {
  retryable: boolean;
  detail: string | undefined;

  constructor(message: string, opts: { retryable: boolean; detail?: string; cause?: unknown }) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "JobError";
    this.retryable = opts.retryable;
    this.detail = opts.detail;
  }
}

/** A problem with the uploaded file. Never retried. */
export function inputError(message: string, detail?: string): JobError {
  return new JobError(message, { retryable: false, detail });
}

/** True when `err` is the rejection produced by an aborted AbortSignal. */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}
