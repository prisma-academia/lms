"use client";

/**
 * PUT one part to a presigned S3 URL.
 *
 * XMLHttpRequest, not fetch: fetch has no upload-progress event, and a
 * multi-gigabyte upload with no per-part progress is indistinguishable from a
 * hung one.
 */

export type PutPartResult =
  | { ok: true; etag: string }
  | { ok: false; status: number; message: string };

/**
 * A part that has sent nothing for this long is treated as dead. Long enough
 * that a congested-but-moving link never trips it; short enough that a socket
 * silently dropped by a Wi-Fi handover does not hold a part slot forever.
 */
export const STALL_TIMEOUT_MS = 60_000;

export function putPart(input: {
  url: string;
  body: Blob;
  signal?: AbortSignal;
  onProgress?: (sentBytes: number) => void;
  stallMs?: number;
}): Promise<PutPartResult> {
  return new Promise((resolve) => {
    if (input.signal?.aborted) return resolve({ ok: false, status: -2, message: "Aborted." });

    const xhr = new XMLHttpRequest();
    xhr.open("PUT", input.url, true);

    const stallMs = input.stallMs ?? STALL_TIMEOUT_MS;
    let lastActivity = Date.now();
    let stalled = false;
    let settled = false;

    // A progress watchdog rather than xhr.timeout: a timeout caps the whole
    // request, which would kill a slow-but-healthy part on a weak uplink. What
    // matters is whether bytes are still moving.
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity < stallMs) return;
      stalled = true;
      xhr.abort();
    }, Math.min(5_000, stallMs));
    const touch = () => {
      lastActivity = Date.now();
    };

    const abort = () => xhr.abort();
    input.signal?.addEventListener("abort", abort, { once: true });

    const settle = (r: PutPartResult) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      input.signal?.removeEventListener("abort", abort);
      resolve(r);
    };

    xhr.upload.onprogress = (e) => {
      touch();
      if (e.lengthComputable) input.onProgress?.(e.loaded);
    };
    // Once the body is sent, S3's response is the remaining activity.
    xhr.upload.onload = touch;
    xhr.onreadystatechange = touch;

    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        return settle({ ok: false, status: xhr.status, message: `Upload failed (${xhr.status}).` });
      }
      // The bucket CORS policy MUST include ExposeHeaders: ["ETag"]. Without it
      // this reads null even on a successful PUT and the upload can never be
      // completed — so it is reported as a configuration error, not a transient
      // one, because retrying will never fix it.
      const etag = xhr.getResponseHeader("ETag");
      if (!etag) {
        return settle({
          ok: false,
          status: -1,
          message:
            "Storage did not expose the ETag header. The bucket's CORS policy needs ExposeHeaders: [\"ETag\"].",
        });
      }
      settle({ ok: true, etag });
    };

    // Network-level failure: no status is available, so 0 signals "retryable".
    xhr.onerror = () => settle({ ok: false, status: 0, message: "Network error." });
    xhr.ontimeout = () => settle({ ok: false, status: 0, message: "Upload timed out." });
    // A watchdog abort is a stall, which is retryable (status 0). Any other
    // abort came from pause or cancel (-2), which the caller must not retry.
    xhr.onabort = () =>
      settle(
        stalled
          ? {
              ok: false,
              status: 0,
              message: `The upload stalled — no progress for ${Math.round(stallMs / 1000)} seconds.`,
            }
          : { ok: false, status: -2, message: "Aborted." }
      );

    xhr.send(input.body);
  });
}
