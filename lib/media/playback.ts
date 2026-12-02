import { env } from "@/lib/env";
import { createPresignedDownload, s3Configured } from "@/lib/storage/s3";
import { signPlaybackToken } from "@/lib/media/playback-token";
import { resolveMediaKind } from "@/lib/media/kind";
import { isProgressivelyPlayable } from "@/lib/media/media-gate";
import type { MediaPayload, MediaTrack } from "@/components/media/types";
import type { MediaKind, MediaProcessingStatus, MediaTrackKind } from "@/lib/generated/prisma/enums";
import type { Prisma } from "@/lib/generated/prisma/client";

/**
 * The single place playback URLs are minted.
 *
 * Library and lesson media are NOT publicly readable (the bucket only serves
 * branding, site and thumbnail prefixes anonymously). Every surface that plays
 * or downloads an item — learner library, course lesson, staff preview —
 * decides access in its own context and then calls this, so the URL rules
 * (TTLs, attachment downloads, which originals are web-playable, HLS tokens)
 * cannot drift between surfaces.
 */

/** Prisma `select` covering everything `buildPlaybackUrls` reads. */
export const PLAYBACK_ITEM_SELECT = {
  id: true,
  tenantId: true,
  key: true,
  name: true,
  originalFilename: true,
  contentType: true,
  mediaKind: true,
  posterKey: true,
  hlsMasterKey: true,
  renditionsJson: true,
  processingStatus: true,
  processingProgress: true,
  processingError: true,
  tracks: {
    select: { kind: true, lang: true, label: true, key: true, isDefault: true },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  },
} satisfies Prisma.LibraryItemSelect;

export type PlaybackItem = {
  id: string;
  tenantId: string;
  key: string;
  name: string;
  originalFilename: string | null;
  contentType: string;
  mediaKind: MediaKind | string;
  posterKey: string | null;
  hlsMasterKey: string | null;
  renditionsJson: unknown;
  processingStatus: MediaProcessingStatus | string;
  processingProgress: number | null;
  processingError: string | null;
  tracks?: { kind: MediaTrackKind | string; lang: string; label: string; key: string; isDefault: boolean }[];
};

// QuickTime counts as progressive: the common case (H.264 from a phone or
// screen recorder) plays in Chromium and Safari; when it does not, the player
// waits for the HLS ladder instead.
export { isProgressivelyPlayable };

function renditionsOf(json: unknown): { name: string; height: number }[] {
  if (!Array.isArray(json)) return [];
  return json
    .map((r) => r as { name?: unknown; height?: unknown })
    .filter((r) => typeof r.name === "string" && typeof r.height === "number")
    .map((r) => ({ name: r.name as string, height: r.height as number }))
    .sort((a, b) => b.height - a.height);
}

export type PlaybackUrls = Pick<
  MediaPayload,
  | "playbackUrl"
  | "posterUrl"
  | "stream"
  | "processing"
  | "downloadUrl"
  | "refreshUrl"
  | "progressUrl"
  | "expiresAt"
  | "tracks"
>;

export async function buildPlaybackUrls(
  item: PlaybackItem,
  opts: {
    canDownload: boolean;
    /** GET endpoint that returns a fresh payload. */
    refreshUrl: string | null;
    /** PUT endpoint for watch reports; null disables tracking. */
    progressUrl: string | null;
  }
): Promise<PlaybackUrls> {
  const ttl = env.MEDIA_SIGNED_URL_TTL_SECONDS;
  const kind = resolveMediaKind({ mediaKind: item.mediaKind, contentType: item.contentType, name: item.name });
  const status = (item.processingStatus ?? "NONE") as MediaProcessingStatus;
  const processing = {
    status,
    progress: item.processingProgress,
    error: status === "FAILED" ? item.processingError : null,
  };

  if (!s3Configured()) {
    return {
      playbackUrl: null,
      posterUrl: null,
      stream: null,
      processing,
      downloadUrl: null,
      refreshUrl: opts.refreshUrl,
      progressUrl: opts.progressUrl,
      expiresAt: null,
      tracks: [],
    };
  }

  const ready = kind === "VIDEO" && status === "READY" && !!item.hlsMasterKey;
  // Video: the original only when a browser can stream it as-is. Everything
  // else (audio, PDF, images, documents) is served as the original file.
  const wantOriginal = kind === "VIDEO" ? isProgressivelyPlayable(item.contentType) : true;

  const filename = item.originalFilename || item.name;
  const [playbackUrl, posterUrl, downloadUrl, tracks] = await Promise.all([
    wantOriginal ? createPresignedDownload(item.key, ttl) : Promise.resolve(null),
    item.posterKey ? createPresignedDownload(item.posterKey, ttl) : Promise.resolve(null),
    opts.canDownload ? createPresignedDownload(item.key, ttl, { downloadFilename: filename }) : Promise.resolve(null),
    Promise.all(
      (item.tracks ?? []).map(
        async (t): Promise<MediaTrack> => ({
          src: await createPresignedDownload(t.key, ttl),
          srclang: t.lang,
          label: t.label,
          kind: t.kind === "CAPTIONS" ? "captions" : "subtitles",
          default: t.isDefault,
        })
      )
    ),
  ]);

  const tokenTtl = env.MEDIA_TOKEN_TTL_SECONDS;
  const stream = ready
    ? {
        hlsUrl: `/api/media/stream/${signPlaybackToken(item.tenantId, item.id, tokenTtl)}/master.m3u8`,
        renditions: renditionsOf(item.renditionsJson),
      }
    : null;

  // The earliest expiry of anything in the payload; the player refreshes
  // before (or, after a sleep, upon) reaching it.
  const expiresAt = new Date(Date.now() + Math.min(ttl, tokenTtl) * 1000).toISOString();

  return {
    playbackUrl,
    posterUrl,
    stream,
    processing,
    downloadUrl,
    refreshUrl: opts.refreshUrl,
    progressUrl: opts.progressUrl,
    expiresAt,
    tracks,
  };
}

/** Signed URL for a bare asset key (legacy FILE lessons with no library item). */
export async function signedAssetUrl(key: string | null): Promise<string | null> {
  if (!key || !s3Configured()) return null;
  return createPresignedDownload(key, env.MEDIA_SIGNED_URL_TTL_SECONDS);
}
