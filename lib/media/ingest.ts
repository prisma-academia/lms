import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { isBlockedAddress } from "@/lib/integrations/safe-fetch";
import { filenameFromUrl, mediaProcessingEnabled } from "@/lib/media/jobs";
import { EXTENSION_CONTENT_TYPES, LIBRARY_CONTENT_TYPES } from "@/lib/media/upload-types";
import { getAvailableBytes } from "@/lib/storage/quota";
import type { MediaKind } from "@/lib/generated/prisma/enums";

/**
 * "Import from a link": create a library item for a remote video/audio file
 * and queue an INGEST_URL job. The media-worker streams the file into the
 * item's storage key (with its own SSRF guard, which is the authoritative one:
 * it resolves DNS and pins the connection), then the app queues the normal
 * VIDEO_HLS / AUDIO_PROBE job, exactly as after a browser upload.
 * docs/media-pipeline.md, "INGEST_URL".
 *
 * The link is the INGEST_URL job's `payload` ({ url }). Until the bytes land
 * the item has `sizeBytes = 0` (see `pendingIngestUrl` in lib/media/jobs.ts).
 *
 * Call it inside the tenant's request context, like any tenant route. Auditing
 * is the caller's (it has the request's ip and user agent).
 */

const MAX_URL_LENGTH = 2048;

/** Request body for an import route. */
export const ImportMediaFromUrlInput = z.object({
  url: z.string().trim().min(1).max(MAX_URL_LENGTH),
  title: z.string().trim().min(1).max(300),
  folderId: z.string().min(1).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
});
export type ImportMediaFromUrlInput = z.infer<typeof ImportMediaFromUrlInput>;

export type ImportMediaFromUrlParams = {
  tenantId: string;
  actorUserId: string | null;
  url: string;
  title: string;
  folderId?: string | null;
  description?: string | null;
};

const LOCAL_NAMES = /^(localhost|localhost\.localdomain|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i;

function invalid(message: string): DomainError {
  return new DomainError(400, "invalid_url", message);
}

/**
 * Syntactic checks, done here so a bad link fails at once instead of as a
 * FAILED job a minute later: http(s), no credentials, not a local name, and not
 * a private/reserved IP literal. DNS is left to the worker, which resolves from
 * its own network and connects to exactly the address it vetted.
 */
export function validateImportUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_URL_LENGTH) throw invalid("That link is too long.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid("That is not a valid link.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("Only http:// and https:// links can be imported.");
  }
  if (url.username || url.password) throw invalid("Links with a username or password are not allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) throw invalid("That link has no host.");
  if (LOCAL_NAMES.test(host)) throw invalid("That link points to a private network.");
  if (isIP(host) && isBlockedAddress(host)) throw invalid("That link points to a private or reserved address.");
  url.hash = "";
  return url;
}

function extensionOf(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}

/**
 * Kind and storage type from the link's extension: audio for audio
 * extensions, video otherwise (the default). A link that is plainly something
 * else (a .pdf, an image, a document) is refused, since only media is fetched.
 */
export function guessImportType(url: URL): { mediaKind: MediaKind; contentType: string; ext: string } {
  const ext = extensionOf(url);
  const known = ext ? EXTENSION_CONTENT_TYPES[ext] : undefined;
  if (known?.startsWith("audio/")) return { mediaKind: "AUDIO", contentType: known, ext: LIBRARY_CONTENT_TYPES[known] ?? ext };
  if (known?.startsWith("video/")) return { mediaKind: "VIDEO", contentType: known, ext: LIBRARY_CONTENT_TYPES[known] ?? ext };
  if (known) {
    throw new DomainError(400, "not_media", `That link points to a .${ext} file. Only video and audio can be imported from a link.`);
  }
  // No or unknown extension (download.php?id=3, /files/abc): assume video; the
  // worker records the server's real type and ffprobe has the final word.
  return { mediaKind: "VIDEO", contentType: "application/octet-stream", ext: "bin" };
}

export async function importMediaFromUrl(input: ImportMediaFromUrlParams) {
  if (!mediaProcessingEnabled()) {
    throw new DomainError(503, "processing_unavailable", "Importing from a link needs the media worker, which isn't set up on this server.");
  }
  const url = validateImportUrl(input.url);
  const title = input.title.trim();
  if (!title) throw new DomainError(400, "invalid_title", "A title is required.");

  if (input.folderId) {
    const folder = await prisma.libraryFolder.findFirst({ where: { id: input.folderId, tenantId: input.tenantId } });
    if (!folder) throw new DomainError(400, "invalid_folder", "Library folder not found.");
  }

  // The size is unknown until the worker fetches it, so only refuse here when
  // nothing at all is left. The worker is capped at the free space when it
  // claims the job, and completion re-checks before counting the bytes.
  if ((await getAvailableBytes(input.tenantId)) <= BigInt(0)) {
    throw new DomainError(413, "quota_exceeded", "Your storage is full. Free some space or upgrade your plan to import media.");
  }

  const { mediaKind, contentType, ext } = guessImportType(url);
  const key = `tenants/${input.tenantId}/library/${randomBytes(8).toString("hex")}.${ext}`;
  const description = input.description?.trim() || null;
  const filename = filenameFromUrl(url.toString());

  // Item and job in one statement: there is never an import without its job.
  return prisma.libraryItem.create({
    data: {
      tenantId: input.tenantId,
      name: filename ?? `${title.slice(0, 190)}.${ext}`,
      key,
      contentType,
      sizeBytes: BigInt(0),
      mediaKind,
      originalFilename: filename,
      folderId: input.folderId ?? null,
      createdById: input.actorUserId,
      title,
      description,
      processingStatus: "QUEUED",
      mediaJobs: {
        create: { tenantId: input.tenantId, kind: "INGEST_URL", nextAttemptAt: new Date(), payload: { url: url.toString() } },
      },
    },
  });
}
