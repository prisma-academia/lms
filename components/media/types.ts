import type { MediaKind } from "@/lib/generated/prisma/enums";

export type MediaSource = { url: string; type: string; label: string; height?: number };

export type MediaTrack = {
  src: string;
  srclang: string;
  label: string;
  kind: "captions" | "subtitles";
  default?: boolean;
};

export type MediaAccess =
  | { state: "open"; via?: string; canDownload: boolean }
  | { state: "locked-paid"; purchasable: true; priceCents: number | null; currency: string | null }
  | { state: "locked-assign"; purchasable: false; priceCents: null; currency: null };

export type MediaResource = {
  id: string;
  name: string;
  title: string | null;
  description: string | null;
  contentType: string;
  mediaKind: MediaKind;
  sizeBytes: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  /** Pre-computed waveform buckets; absent means the audio player falls back. */
  peaks?: number[] | null;
  tags: { id: string; name: string }[];
  folder: { id: string; name: string } | null;
  isFree: boolean;
  priceCents: number | null;
  currency: string | null;
  createdAt: string;
};

export type MediaProcessingStatus = "NONE" | "QUEUED" | "PROCESSING" | "READY" | "FAILED";

export type MediaProcessingState = {
  status: MediaProcessingStatus;
  /** 0..100 while PROCESSING. */
  progress: number | null;
  /** Why it FAILED (staff-facing wording). */
  error: string | null;
};

/** Adaptive stream produced by the media-worker (docs/media-pipeline.md). */
export type MediaStream = {
  /** Same-origin HLS master playlist URL carrying a short-lived playback token. */
  hlsUrl: string;
  renditions: { name: string; height: number }[];
};

export type MediaPayload = {
  item: MediaResource;
  access: MediaAccess;
  /**
   * The original file, signed and short-lived. For video this is only set when
   * a browser can play the original progressively (mp4/webm/mov); otherwise the
   * player waits for `stream`.
   */
  playbackUrl: string | null;
  posterUrl: string | null;
  /** HLS ladder, once processing finished. Preferred over `playbackUrl`. */
  stream?: MediaStream | null;
  processing?: MediaProcessingState | null;
  /** Saves as a file (Content-Disposition: attachment). Null = no download right. */
  downloadUrl?: string | null;
  /**
   * GET endpoint returning a fresh payload ({ data: MediaPayload }). The player
   * calls it to recover when signed URLs expire mid-session, and to poll while
   * the video is still processing.
   */
  refreshUrl?: string | null;
  /** PUT endpoint for watch reports. Null = don't track (staff preview). */
  progressUrl?: string | null;
  /** When the signed URLs in this payload stop working. */
  expiresAt?: string | null;
  /** @deprecated superseded by `stream`; kept for older callers. */
  sources?: MediaSource[];
  tracks?: MediaTrack[];
  progress?: {
    positionSeconds: number;
    completed: boolean;
    /** Seconds genuinely watched (lib/media/watch-ranges.ts). */
    watchedSeconds?: number;
  } | null;
};

export function displayTitle(r: MediaResource): string {
  return r.title || r.name;
}
