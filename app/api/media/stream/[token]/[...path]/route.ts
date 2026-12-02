import { posix } from "node:path";
import { rawPrisma } from "@/lib/db/raw-client";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { createPresignedDownload, getObjectText } from "@/lib/storage/s3";
import { verifyPlaybackToken } from "@/lib/media/playback-token";
import {
  isMasterPlaylist,
  mediaPlaylistKeys,
  resolvePlaylistUri,
  rewriteMasterPlaylist,
  rewriteMediaPlaylist,
} from "@/lib/media/hls-rewrite";

export const dynamic = "force-dynamic";

/**
 * Serves an item's HLS playlists from private storage (docs/media-pipeline.md).
 *
 *   /api/media/stream/<token>/master.m3u8        → variants point back here
 *   /api/media/stream/<token>/720p/index.m3u8    → segments point at presigned GETs
 *
 * Access was decided when the token was issued (lib/media/playback.ts); this
 * route only verifies it, so it works on any host, without a session, and for
 * native HLS players (Safari/iOS) that fetch playlists themselves. Video bytes
 * never pass through here — only a few KB of playlist text.
 *
 * Rewritten media playlists are cached per playlist for a sixth of the signed
 * URL lifetime: every served segment URL then still has most of its life left,
 * and a popular video costs one round of signing per hour, not per viewer.
 */

type CacheEntry = { text: string; until: number };
const CACHE_KEY = Symbol.for("prisma-lms.hls-playlist-cache");
const cacheGlobal = globalThis as typeof globalThis & { [CACHE_KEY]?: Map<string, CacheEntry> };
const cache: Map<string, CacheEntry> = cacheGlobal[CACHE_KEY] ?? (cacheGlobal[CACHE_KEY] = new Map());
const MAX_ENTRIES = 300;
const RAW_TTL_MS = 60 * 60 * 1000;

async function cached(key: string, ttlMs: number, load: () => Promise<string>): Promise<string> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.text;
  const text = await load();
  if (cache.size >= MAX_ENTRIES) {
    // Maps iterate in insertion order: drop the oldest tenth.
    let n = Math.ceil(MAX_ENTRIES / 10);
    for (const k of cache.keys()) {
      cache.delete(k);
      if (--n <= 0) break;
    }
  }
  cache.set(key, { text, until: Date.now() + ttlMs });
  return text;
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function GET(_request: Request, ctx: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path } = await ctx.params;

  const claims = verifyPlaybackToken(token);
  // 403, not 404: hls.js treats it as fatal at once, and the player then asks
  // its refresh endpoint for a new token instead of retrying a dead one.
  if (!claims) return plain(403, "This playback link has expired.");

  const item = await rawPrisma.libraryItem.findFirst({
    where: { id: claims.i, tenantId: claims.t },
    select: { hlsMasterKey: true, processingStatus: true, processedAt: true },
  });
  if (!item || item.processingStatus !== "READY" || !item.hlsMasterKey) {
    return plain(404, "This video is not available for streaming.");
  }

  const rel = path.join("/");
  if (!rel.endsWith(".m3u8")) return plain(404, "Not a playlist.");

  const masterKey = item.hlsMasterKey;
  const rootDir = posix.dirname(masterKey);
  const playlistKey = rel === "master.m3u8" ? masterKey : resolvePlaylistUri(masterKey, rel, rootDir);
  if (!playlistKey) return plain(404, "Not found.");

  // Re-processing rewrites the same keys; the version keeps caches honest.
  const version = item.processedAt?.getTime() ?? 0;

  let raw: string;
  try {
    raw = await cached(`raw:${playlistKey}@${version}`, RAW_TTL_MS, () => getObjectText(playlistKey));
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === "NoSuchKey" || name === "NotFound") return plain(404, "Not found.");
    logger.error({ err, playlistKey }, "hls_playlist_fetch_failed");
    return plain(502, "Could not load the stream. Try again.");
  }

  let body: string;
  if (isMasterPlaylist(raw)) {
    // Carries the token, so it is per-viewer and cheap: never cached.
    body = rewriteMasterPlaylist(raw, playlistKey, (relPath) =>
      `/api/media/stream/${token}/${relPath.split("/").map(encodeURIComponent).join("/")}`
    );
  } else {
    const ttl = env.MEDIA_SIGNED_URL_TTL_SECONDS;
    body = await cached(`media:${playlistKey}@${version}`, Math.floor((ttl * 1000) / 6), async () => {
      const keys = mediaPlaylistKeys(raw, playlistKey, rootDir);
      const signed = new Map<string, string>();
      await Promise.all(
        keys.map(async (k) => {
          signed.set(k, await createPresignedDownload(k, ttl));
        })
      );
      return rewriteMediaPlaylist(raw, playlistKey, rootDir, signed);
    });
  }

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/vnd.apple.mpegurl",
      // Private: the body embeds signed URLs. Short: a quality switch an hour
      // in must not reuse a playlist whose URLs are about to lapse.
      "cache-control": "private, max-age=60",
    },
  });
}
