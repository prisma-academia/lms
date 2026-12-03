import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { inputError, JobError } from "../errors.ts";
import { log } from "../log.ts";
import { BlockedUrlError, checkUrlShape, guardedLookup } from "../net-guard.ts";
import type { Storage } from "../s3.ts";

/**
 * INGEST_URL (docs/media-pipeline.md): stream a remote http(s) file straight
 * into the item's storage key, with no local disk. The app then queues the
 * normal VIDEO_HLS / AUDIO_PROBE job for the item, which re-reads it from S3.
 *
 * The URL was typed in by an academy, so the fetch is defended (net-guard.ts):
 * http(s) only, every DNS answer vetted and the socket pinned to it, redirects
 * followed by hand (at most 3, each hop re-checked), a byte cap enforced on
 * Content-Length and on the bytes actually streamed, a content-type allowlist,
 * and connect / idle timeouts.
 */

export const MAX_INGEST_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 60_000;

export type IngestSpec = {
  url: string;
  /** Where the bytes go: the item's source key (tenants/{t}/library/{rand}.{ext}). */
  destKey: string;
  /** The app's guess from the URL's extension; used when the server says octet-stream. */
  contentTypeHint: string;
  /** min(4 GB, the tenant's free quota when claimed). */
  maxBytes: number;
};

export type IngestResult = { sizeBytes: number; contentType: string };

type Options = {
  signal?: AbortSignal;
  /** 0..1 when the server sent Content-Length. */
  onProgress?: (fraction: number) => void;
};

/** Media types accepted as-is; anything else is refused before a byte is stored. */
function acceptedType(ct: string): boolean {
  if (ct.startsWith("video/") || ct.startsWith("audio/")) {
    // Playlists are text that points elsewhere, not media: ffmpeg would follow them.
    return !/mpegurl|x-scpls|dash\+xml/.test(ct);
  }
  return ct === "" || ct === "application/octet-stream" || ct === "binary/octet-stream";
}

/** Text documents that sometimes arrive labelled as media or octet-stream. */
function looksLikeText(head: Buffer): boolean {
  const s = head.subarray(0, 64).toString("latin1").replace(/^\xEF\xBB\xBF/, "").trimStart().toLowerCase();
  return (
    s.startsWith("#extm3u") ||
    s.startsWith("ffconcat") ||
    s.startsWith("<!doctype") ||
    s.startsWith("<html") ||
    s.startsWith("<?xml") ||
    s.startsWith("<mpd") ||
    s.startsWith("[playlist]")
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, "")} GB`;
  if (bytes >= 1024 ** 2) return `${Math.floor(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.floor(bytes / 1024))} KB`;
}

function tooLarge(cap: number): JobError {
  return cap < MAX_INGEST_BYTES
    ? inputError(`The file is larger than the academy's remaining storage (${formatSize(cap)}).`)
    : inputError(`The file is larger than the ${formatSize(MAX_INGEST_BYTES)} import limit.`);
}

/** One GET, without following redirects. Resolves when headers arrive. */
function request(url: URL, signal: AbortSignal | undefined): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(url, {
      method: "GET",
      headers: {
        "user-agent": "media-worker/1.0 (media import)",
        accept: "video/*, audio/*, application/octet-stream;q=0.9, */*;q=0.1",
        "accept-encoding": "identity",
      },
      // A fresh connection every time, resolved through the guard: the socket
      // connects to exactly the address that was vetted.
      agent: false,
      lookup: guardedLookup as unknown as http.RequestOptions["lookup"],
      signal,
    });

    // Connect = DNS + TCP; `connecting` is true for both.
    req.once("socket", (socket) => {
      if (!socket.connecting) return;
      const t = setTimeout(() => {
        req.destroy(new JobError(`Could not connect to ${url.host} within ${CONNECT_TIMEOUT_MS / 1000} s.`, { retryable: true }));
      }, CONNECT_TIMEOUT_MS);
      socket.once("connect", () => clearTimeout(t));
      socket.once("close", () => clearTimeout(t));
    });
    // Until the headers arrive: socket inactivity. Disabled for the body,
    // which has its own idle timer that pauses while S3 drains a part.
    req.setTimeout(IDLE_TIMEOUT_MS, () => {
      req.destroy(new JobError(`${url.host} stopped responding.`, { retryable: true }));
    });
    req.once("response", (res) => {
      req.setTimeout(0);
      resolve(res);
    });
    // `on`, not `once`: an abort or destroy after the headers can emit again.
    req.on("error", reject);
    req.end();
  });
}

function describeNetworkError(err: unknown, host: string): JobError {
  if (err instanceof JobError) return err;
  if (err instanceof BlockedUrlError) return inputError(err.message);
  const e = err as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
  const code = e?.code ?? e?.cause?.code;
  if (code === "EBLOCKEDADDRESS") return inputError("The media link points to a private or reserved address.");
  if (code === "ENOTFOUND") return inputError(`Could not find the server ${host}. Check the link.`);
  if (code && /^ERR_TLS|CERT|SSL|UNABLE_TO_VERIFY|SELF_SIGNED/.test(code)) {
    return inputError(`The secure connection to ${host} failed (${code}).`);
  }
  return new JobError(`Could not download from ${host}${code ? ` (${code})` : ""}. It will be retried.`, {
    retryable: true,
    cause: err,
  });
}

/** Follow up to MAX_REDIRECTS redirects by hand, checking every hop. Returns the final 2xx response. */
async function open(raw: string, signal: AbortSignal | undefined): Promise<{ res: IncomingMessage; url: URL }> {
  let current = raw;
  for (let hop = 0; ; hop++) {
    let url: URL;
    try {
      url = checkUrlShape(current);
    } catch (err) {
      throw describeNetworkError(err, "");
    }
    let res: IncomingMessage;
    try {
      res = await request(url, signal);
    } catch (err) {
      signal?.throwIfAborted();
      throw describeNetworkError(err, url.host);
    }

    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (status >= 300 && status < 400 && location) {
      res.destroy();
      if (hop >= MAX_REDIRECTS) throw inputError(`The media link redirects more than ${MAX_REDIRECTS} times.`);
      try {
        current = new URL(location, url).toString();
      } catch {
        throw inputError("The media link redirects to an invalid address.");
      }
      log("debug", "ingest_redirect", { status, to: new URL(current).host });
      continue;
    }
    if (status >= 200 && status < 300 && status !== 204 && status !== 205) return { res, url };

    res.destroy();
    if (status === 408 || status === 429 || status >= 500) {
      throw new JobError(`${url.host} answered HTTP ${status}. It will be retried.`, { retryable: true });
    }
    throw inputError(`${url.host} answered HTTP ${status}${status === 401 || status === 403 ? " (the link needs a login or has expired)" : status === 404 || status === 410 ? " (file not found)" : ""}.`);
  }
}

/**
 * The response body with the byte cap, the text sniff and an idle timer that
 * only runs while waiting on the network (not while S3 drains a part).
 */
async function* metered(
  res: IncomingMessage,
  cap: number,
  expected: number | null,
  onBytes: (total: number) => void
): AsyncGenerator<Buffer> {
  const it = res[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const next = it.next();
      next.catch(() => {}); // still pending if the idle timer wins; never unhandled
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new JobError("The download stalled for 60 s. It will be retried.", { retryable: true })),
          IDLE_TIMEOUT_MS
        );
      });
      let r: IteratorResult<Buffer>;
      try {
        r = await Promise.race([next, idle]);
      } finally {
        clearTimeout(timer);
      }
      if (r.done) {
        finished = true;
        // Checked before the upload is completed, so a cut-off body is never stored.
        if (expected !== null && total !== expected) {
          throw new JobError(`The download ended early (${total} of ${expected} bytes). It will be retried.`, { retryable: true });
        }
        return;
      }
      const chunk = r.value;
      if (total === 0 && looksLikeText(chunk)) {
        throw inputError("The link returns a web page or playlist, not a media file. Use a direct download link to the file.");
      }
      total += chunk.byteLength;
      if (total > cap) throw tooLarge(cap);
      onBytes(total);
      yield chunk;
    }
  } finally {
    if (!finished) res.destroy();
  }
}

export async function ingestUrl(spec: IngestSpec, storage: Storage, opts: Options = {}): Promise<IngestResult> {
  const { signal, onProgress } = opts;
  const cap = Math.max(0, Math.min(MAX_INGEST_BYTES, spec.maxBytes || MAX_INGEST_BYTES));
  if (cap <= 0) throw inputError("The academy has no storage left for this file.");
  if (!/^tenants\/[^/]+\/library\/[^/]+$/.test(spec.destKey)) {
    throw new JobError("The import has an invalid destination.", { retryable: false, detail: spec.destKey });
  }

  const { res, url } = await open(spec.url, signal);

  const ct = (res.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!acceptedType(ct)) {
    res.destroy();
    if (ct === "text/html" || ct === "application/xhtml+xml") {
      throw inputError("The link opens a web page, not a media file. Use a direct download link to the video or audio file.");
    }
    throw inputError(`The link returned "${ct.slice(0, 80)}", not a video or audio file.`);
  }

  const declared = Number(res.headers["content-length"]);
  const length = Number.isFinite(declared) && declared > 0 ? declared : null;
  if (length !== null && length > cap) {
    res.destroy();
    throw tooLarge(cap);
  }

  // What the object is stored as: the server's media type when it named one,
  // else the app's guess from the extension (ffprobe decides later anyway).
  const generic = ct === "" || ct.endsWith("octet-stream");
  const contentType = generic ? spec.contentTypeHint || "application/octet-stream" : ct;

  const t0 = Date.now();
  let sizeBytes: number;
  try {
    sizeBytes = await storage.uploadStream(
      spec.destKey,
      metered(res, cap, length, (n) => {
        if (length) onProgress?.(Math.min(1, n / length));
      }),
      { contentType, signal, emptyError: () => inputError("The link returned an empty file.") }
    );
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof JobError || (err && typeof err === "object" && "$metadata" in err)) throw err;
    throw describeNetworkError(err, url.host);
  }
  log("info", "ingest_downloaded", { host: url.host, bytes: sizeBytes, contentType, ms: Date.now() - t0 });
  return { sizeBytes, contentType };
}
