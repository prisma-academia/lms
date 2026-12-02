import { createWriteStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { Config } from "./env.ts";
import { inputError, JobError } from "./errors.ts";
import { log } from "./log.ts";

const IMMUTABLE = "public, max-age=31536000, immutable";

const TYPES: Record<string, { contentType: string; cacheControl: string }> = {
  ".m3u8": { contentType: "application/vnd.apple.mpegurl", cacheControl: "no-cache" },
  ".mp4": { contentType: "video/mp4", cacheControl: IMMUTABLE },
  ".m4s": { contentType: "video/iso.segment", cacheControl: IMMUTABLE },
  ".jpg": { contentType: "image/jpeg", cacheControl: "no-cache" },
};

export function objectHeaders(file: string): { contentType: string; cacheControl: string } {
  return TYPES[path.extname(file).toLowerCase()] ?? { contentType: "application/octet-stream", cacheControl: "no-cache" };
}

/** Upload order: media first, then media playlists, then the master, so no playlist ever names a missing object. */
function rank(rel: string): number {
  if (!rel.endsWith(".m3u8")) return 0;
  return path.posix.basename(rel) === "master.m3u8" ? 2 : 1;
}

/** Run `fn` over `items`, at most `limit` at a time. Waits for everything in flight before rethrowing the first error. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>, signal?: AbortSignal): Promise<void> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && !signal?.aborted && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
      }
    }
  });
  await Promise.all(lanes);
  signal?.throwIfAborted();
  if (failed) throw firstError;
}

/** Every regular file under `dir`, as posix paths relative to it. */
async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (abs: string, rel: string) => {
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(childAbs, childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  await visit(dir, "");
  return out.sort();
}

/** True for an S3 "not found" on GetObject. */
function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

/**
 * Prefixes the worker may delete under: an item folder, never a tenant or the
 * bucket. A bug upstream must not be able to turn cleanup into a wipe.
 */
function assertItemPrefix(prefix: string): void {
  if (!/^tenants\/[^/]+\/library\/[^/]+\/$/.test(prefix) && !/^tenants\/[^/]+\/library\/[^/]+\/.+/.test(prefix)) {
    throw new Error(`Refusing to delete outside an item folder: "${prefix}"`);
  }
}

export class Storage {
  #client: S3Client;
  #bucket: string;

  constructor(cfg: Config["s3"]) {
    this.#bucket = cfg.bucket;
    this.#client = new S3Client({
      region: cfg.region,
      ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      // Same as the app: only send checksums when an operation requires one.
      // Newer SDKs add CRC32 headers to every PUT by default, which some
      // S3-compatible gateways reject.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 4,
    });
  }

  /** Stream an object to a local file. Returns its size in bytes. */
  async downloadToFile(key: string, file: string, signal?: AbortSignal): Promise<number> {
    let res;
    try {
      res = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }), { abortSignal: signal });
    } catch (err) {
      signal?.throwIfAborted();
      if (isNotFound(err)) throw inputError("The uploaded file is missing from storage.", `GetObject ${key}: not found`);
      throw err;
    }
    if (!res.Body) throw new JobError("Storage returned an empty body for the source file.", { retryable: true });
    await pipeline(res.Body as Readable, createWriteStream(file), { signal });
    return (await stat(file)).size;
  }

  /**
   * PUT every file under `localDir` to `prefix` + its relative path, with the
   * content type and cache policy from docs/media-pipeline.md. `onKey` is told
   * about each key before its PUT starts, so a caller can clean up after a
   * partial upload. Returns the total bytes written.
   */
  async uploadDir(
    localDir: string,
    prefix: string,
    opts: {
      signal?: AbortSignal;
      concurrency?: number;
      onKey?: (key: string) => void;
      onProgress?: (doneBytes: number, totalBytes: number) => void;
    } = {}
  ): Promise<number> {
    const { signal, concurrency = 8, onKey, onProgress } = opts;
    if (prefix && !prefix.endsWith("/")) throw new Error(`Output prefix must end with "/": ${prefix}`);

    const files = await walk(localDir);
    const sizes = new Map<string, number>();
    for (const rel of files) sizes.set(rel, (await stat(path.join(localDir, rel))).size);
    const total = [...sizes.values()].reduce((a, b) => a + b, 0);
    let done = 0;

    for (const phase of [0, 1, 2]) {
      const batch = files.filter((f) => rank(f) === phase);
      await pool(
        batch,
        concurrency,
        async (rel) => {
          const key = `${prefix}${rel}`;
          const body = await readFile(path.join(localDir, rel));
          const { contentType, cacheControl } = objectHeaders(rel);
          onKey?.(key);
          await this.#client.send(
            new PutObjectCommand({
              Bucket: this.#bucket,
              Key: key,
              Body: body,
              ContentLength: body.length,
              ContentType: contentType,
              CacheControl: cacheControl,
            }),
            { abortSignal: signal }
          );
          done += body.length;
          onProgress?.(done, total);
        },
        signal
      );
    }
    return total;
  }

  /** Delete these keys (best effort; returns how many deletes were sent without error). */
  async deleteKeys(keys: string[]): Promise<number> {
    const unique = [...new Set(keys)];
    for (const k of unique) assertItemPrefix(k);
    let deleted = 0;
    for (let i = 0; i < unique.length; i += 1000) {
      const chunk = unique.slice(i, i + 1000);
      try {
        const res = await this.#client.send(
          new DeleteObjectsCommand({
            Bucket: this.#bucket,
            Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
          })
        );
        deleted += chunk.length - (res.Errors?.length ?? 0);
      } catch (err) {
        // Some S3-compatible stores reject the batch call's checksum header;
        // fall back to one DELETE per key.
        log("debug", "s3_batch_delete_failed", { err });
        await pool(chunk, 8, async (Key) => {
          try {
            await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key }));
            deleted++;
          } catch (e) {
            log("warn", "s3_delete_failed", { key: Key, err: e });
          }
        });
      }
    }
    return deleted;
  }

  /** Delete everything under an item's prefix (best effort). Returns the number of keys deleted. */
  async deletePrefix(prefix: string): Promise<number> {
    assertItemPrefix(prefix);
    let deleted = 0;
    let token: string | undefined;
    do {
      const page = await this.#client.send(
        new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: prefix, ContinuationToken: token })
      );
      const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => Boolean(k));
      if (keys.length) deleted += await this.deleteKeys(keys);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return deleted;
  }
}
