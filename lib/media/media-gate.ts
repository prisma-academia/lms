import { parseVideoUrl } from "@/lib/media/video-embed";
import { resolveMediaKind } from "@/lib/media/kind";

/**
 * Does completing this lesson require genuinely watching its media?
 *
 * Shared by the course player (to show "Watch the video to continue") and the
 * completion route (to enforce it), so the button never enables on one side
 * only to 409 on the other. Pure and client-safe.
 *
 * Only true where a watch signal can actually arrive — otherwise the learner
 * would sit behind a button that can never enable:
 *  - VIDEO_URL: providers with a progress API (YouTube, Vimeo, direct files);
 *  - FILE audio: always plays;
 *  - FILE video: once the HLS ladder is ready, or when the original is a
 *    format browsers stream as-is. A just-uploaded .mkv still processing has
 *    nothing to watch yet, so it is dwell-only until it is ready.
 * And never once the learner's player reported it cannot observe playback
 * (`signal: false`: embed blocked, provider API failed, file unplayable).
 */

/** Containers a browser plays progressively (no transcoding needed). */
const PROGRESSIVE_VIDEO = new Set(["video/mp4", "video/webm", "video/ogg", "video/quicktime", "video/x-m4v"]);

export function isProgressivelyPlayable(contentType: string): boolean {
  return PROGRESSIVE_VIDEO.has(contentType.toLowerCase().split(";")[0].trim());
}

export type GateMediaItem = {
  mediaKind: string;
  contentType: string;
  name: string;
  processingStatus: string;
  hlsMasterKey?: string | null;
  /** Client payloads carry this instead of the key. */
  hasStream?: boolean;
};

export function itemIsWatchable(item: GateMediaItem): boolean {
  const kind = resolveMediaKind({ mediaKind: item.mediaKind, contentType: item.contentType, name: item.name });
  if (kind === "AUDIO") return true;
  if (kind !== "VIDEO") return false;
  const ready = item.processingStatus === "READY" && (item.hasStream ?? !!item.hlsMasterKey);
  return ready || isProgressivelyPlayable(item.contentType);
}

export function lessonRequiresWatch(lesson: {
  contentType: string;
  contentJson: unknown;
  libraryItem: GateMediaItem | null;
  /** False once the learner's player reported it cannot observe playback. */
  signal: boolean;
}): boolean {
  if (!lesson.signal) return false;
  if (lesson.contentType === "VIDEO_URL") {
    const url = (lesson.contentJson as { url?: unknown } | null)?.url;
    return typeof url === "string" ? (parseVideoUrl(url)?.hasProgressSignal ?? false) : false;
  }
  if (lesson.contentType === "FILE" && lesson.libraryItem) {
    return itemIsWatchable(lesson.libraryItem);
  }
  return false;
}
