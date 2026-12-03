import { randomBytes } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { audit } from "@/lib/auth/audit";
import { logger } from "@/lib/logger";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  deleteObject,
  headObjectSize,
  isAllowedUploadType,
  libraryKeyFor,
  listUploadedParts,
  MAX_ASSET_BYTES,
  partSizeFor,
  presignUploadPart,
  putObjectBuffer,
  s3Configured,
} from "@/lib/storage/s3";
import {
  assertStorageQuota,
  getTenantStorage,
  recordStorageDelta,
  releaseStorageReservation,
  reserveStorage,
  settleStorageReservation,
} from "@/lib/storage/quota";
import { enqueueMediaJob, jobKindFor, mediaProcessingEnabled, outputPrefixFor } from "@/lib/media/jobs";
import { mediaKindForContentType, resolveMediaKind } from "@/lib/media/kind";
import { MAX_SUBTITLE_BYTES, isLanguageTag, toWebVtt } from "@/lib/media/subtitles";
import { auditFields, type ServiceActor } from "@/lib/courses/actor";

/**
 * Library writes shared by the admin routes (app/api/tenant/library/**) and
 * the Developer API / MCP. Binaries never pass through the app: an upload
 * session hands out presigned S3 part URLs and the client PUTs to them.
 */

/** Idle allowance of an upload session; see app/api/tenant/library/uploads. */
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const PART_URL_TTL_SECONDS = 60 * 60;

export const UploadCreateInput = z.object({
  filename: z.string().min(1).max(300),
  contentType: z.string().min(1).max(200),
  totalBytes: z.number().int().positive(),
  folderId: z.string().min(1).nullable().optional(),
  title: z.string().min(1).max(300).optional(),
  description: z.string().max(5000).optional(),
});

export async function assertFolder(tenantId: string, folderId: string | null | undefined) {
  if (!folderId) return;
  const folder = await prisma.libraryFolder.findFirst({ where: { id: folderId, tenantId } });
  if (!folder) throw new DomainError(400, "invalid_folder", "Library folder not found.");
}

export async function createUploadSession(actor: ServiceActor, input: z.infer<typeof UploadCreateInput>) {
  const body = UploadCreateInput.parse(input);
  if (!s3Configured()) throw new DomainError(503, "storage_unconfigured", "Object storage is not configured.");
  if (!isAllowedUploadType(body.contentType, "library")) throw new DomainError(400, "bad_type", "Unsupported file type.");
  if (body.totalBytes > MAX_ASSET_BYTES.library) {
    throw new DomainError(400, "file_too_large", `Files must be ${Math.floor(MAX_ASSET_BYTES.library / 1024 ** 3)} GB or smaller.`);
  }
  await assertFolder(actor.tenantId, body.folderId);

  // Reserve before creating the S3 upload: if the reservation fails on quota
  // we never leave an orphaned multipart upload behind.
  await assertStorageQuota(actor.tenantId, body.totalBytes);
  const key = libraryKeyFor(actor.tenantId, body.contentType);
  const partSizeBytes = partSizeFor(body.totalBytes);
  const totalParts = Math.max(1, Math.ceil(body.totalBytes / partSizeBytes));
  const { uploadId } = await createMultipartUpload({ key, contentType: body.contentType });

  let session;
  try {
    session = await prisma.libraryUpload.create({
      data: {
        tenantId: actor.tenantId,
        uploadId,
        key,
        contentType: body.contentType,
        mediaKind: mediaKindForContentType(body.contentType),
        originalFilename: body.filename,
        declaredBytes: BigInt(body.totalBytes),
        partSizeBytes,
        totalParts,
        title: body.title ?? null,
        description: body.description ?? null,
        folderId: body.folderId ?? null,
        createdById: actor.userId,
        expiresAt: new Date(Date.now() + UPLOAD_SESSION_TTL_MS),
      },
    });
  } catch (e) {
    await abortMultipartUpload({ key, uploadId }).catch(() => {});
    throw e;
  }
  await reserveStorage(actor.tenantId, BigInt(body.totalBytes));
  return session;
}

async function loadPendingSession(tenantId: string, id: string) {
  const session = await prisma.libraryUpload.findFirst({ where: { id, tenantId } });
  if (!session) throw new DomainError(404, "not_found", "Upload session not found.");
  if (session.status !== "PENDING") throw new DomainError(409, "session_closed", "This upload is no longer active.");
  if (session.expiresAt.getTime() < Date.now()) throw new DomainError(410, "session_expired", "This upload expired. Start it again.");
  return session;
}

/** Presigned PUT URLs for the given parts (or the first `limit` parts). */
export async function presignParts(tenantId: string, id: string, partNumbers?: number[], limit = 100) {
  const session = await loadPendingSession(tenantId, id);
  const wanted = (partNumbers?.length ? [...new Set(partNumbers)] : Array.from({ length: Math.min(limit, session.totalParts) }, (_, i) => i + 1))
    .filter((n) => n >= 1 && n <= session.totalParts)
    .slice(0, limit);
  if (wanted.length === 0) {
    throw new DomainError(400, "bad_part", `This upload has ${session.totalParts} part(s); none of the requested parts exist.`);
  }
  const parts = await Promise.all(
    wanted.map(async (partNumber) => ({
      partNumber,
      url: await presignUploadPart({ key: session.key, uploadId: session.uploadId, partNumber, expiresIn: PART_URL_TTL_SECONDS }),
    }))
  );
  return { session, parts, expiresInSeconds: PART_URL_TTL_SECONDS };
}

/**
 * The uploader posts its whole metadata draft, and an untouched draft carries
 * explicit nulls for the fields the user never filled in.
 */
export const UploadCompleteInput = z.object({
  name: z.string().min(1).max(300).optional(),
  title: z.string().max(300).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  folderId: z.string().min(1).nullable().optional(),
  tagIds: z.array(z.string().min(1)).max(50).nullable().optional(),
  checksumSha256: z.string().max(128).nullable().optional(),
  durationSeconds: z.number().int().min(0).max(24 * 3600).nullable().optional(),
  width: z.number().int().min(0).max(100_000).nullable().optional(),
  height: z.number().int().min(0).max(100_000).nullable().optional(),
  isPublic: z.boolean().nullable().optional(),
  isFree: z.boolean().nullable().optional(),
  priceCents: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
});

function isNoSuchUpload(err: unknown): boolean {
  const e = err as { name?: string; Code?: string } | null;
  return e?.name === "NoSuchUpload" || e?.Code === "NoSuchUpload";
}

function trimmed(v: string | null | undefined): string | null | undefined {
  if (v == null) return v;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

/**
 * Commit an upload session into a LibraryItem and queue it for processing.
 * Parts recorded by the browser uploader are used as-is; when none were
 * recorded (an API client that PUT the parts with curl), the part list is
 * read back from S3.
 */
export async function completeUploadSession(actor: ServiceActor, id: string, input: z.infer<typeof UploadCompleteInput>) {
  const body = UploadCompleteInput.parse(input);
  const session = await prisma.libraryUpload.findFirst({
    where: { id, tenantId: actor.tenantId },
    include: { parts: { orderBy: { partNumber: "asc" } } },
  });
  if (!session) throw new DomainError(404, "not_found", "Upload session not found.");

  // Completing twice must return the existing item, not create a second one.
  if (session.status === "COMPLETED" && session.itemId) {
    const existing = await prisma.libraryItem.findFirst({ where: { id: session.itemId, tenantId: actor.tenantId } });
    if (existing) return { item: existing, queued: false, replay: true };
  }
  if (session.status !== "PENDING") throw new DomainError(409, "session_closed", "This upload is no longer active.");

  let parts = session.parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag }));
  if (parts.length === 0) {
    parts = (await listUploadedParts({ key: session.key, uploadId: session.uploadId }).catch(() => [])).map((p) => ({
      partNumber: p.partNumber,
      etag: p.etag,
    }));
  }
  if (parts.length === 0) throw new DomainError(400, "no_parts", "No parts were uploaded.");
  if (parts.length !== session.totalParts) {
    throw new DomainError(400, "incomplete", `Upload is incomplete (${parts.length} of ${session.totalParts} parts).`);
  }

  const folderId = body.folderId !== undefined ? body.folderId : session.folderId;
  await assertFolder(actor.tenantId, folderId);
  if (body.tagIds && body.tagIds.length > 0) {
    const found = await prisma.libraryTag.findMany({ where: { id: { in: body.tagIds } }, select: { id: true } });
    if (found.length !== new Set(body.tagIds).size) {
      throw new DomainError(400, "invalid_tags", "One or more tags do not belong to this tenant.");
    }
  }
  if (body.isFree === false && (body.priceCents == null || body.priceCents <= 0)) {
    throw new DomainError(400, "price_required", "A paid item needs a price above zero.");
  }

  let headBytes: number | null = null;
  try {
    await completeMultipartUpload({ key: session.key, uploadId: session.uploadId, parts });
  } catch (err) {
    // A previous attempt can complete the S3 side and then die before the
    // item row is written. If the object is there, carry on from it.
    if (!isNoSuchUpload(err)) throw err;
    headBytes = await headObjectSize(session.key).catch(() => null);
    if (headBytes == null) throw err;
  }

  // Authoritative size: a client can under-declare totalBytes.
  const actualBytes = headBytes ?? (await headObjectSize(session.key));
  const { storageUsedBytes, storageQuotaBytes, storageReservedBytes } = await getTenantStorage(actor.tenantId);
  const committedWithoutThis = storageUsedBytes + storageReservedBytes - session.declaredBytes;
  if (committedWithoutThis + BigInt(actualBytes) > storageQuotaBytes) {
    await deleteObject(session.key).catch(() => {});
    await prisma.libraryUpload.update({ where: { id: session.id }, data: { status: "ABORTED" } });
    await releaseStorageReservation(actor.tenantId, session.declaredBytes);
    throw new DomainError(413, "quota_exceeded", "The uploaded file is larger than declared and does not fit in your remaining storage.");
  }

  const item = await prisma.libraryItem.create({
    data: {
      tenantId: actor.tenantId,
      name: body.name ?? session.originalFilename,
      key: session.key,
      contentType: session.contentType,
      sizeBytes: BigInt(actualBytes),
      mediaKind: session.mediaKind,
      originalFilename: session.originalFilename,
      folderId: folderId ?? null,
      createdById: actor.userId,
      title: trimmed(body.title) ?? session.title,
      description: trimmed(body.description) ?? session.description,
      checksumSha256: body.checksumSha256 ?? null,
      durationSeconds: body.durationSeconds ?? null,
      width: body.width ?? null,
      height: body.height ?? null,
      isPublic: body.isPublic ?? false,
      isFree: body.isFree ?? true,
      priceCents: body.priceCents ?? null,
      currency: body.currency ?? null,
      tags: body.tagIds?.length
        ? { create: [...new Set(body.tagIds)].map((tagId) => ({ tenantId: actor.tenantId, tagId })) }
        : undefined,
    },
    include: {
      folder: { select: { name: true } },
      tags: { include: { tag: { select: { id: true, name: true } } } },
    },
  });

  await prisma.libraryUpload.update({
    where: { id: session.id },
    data: { status: "COMPLETED", itemId: item.id, uploadedBytes: BigInt(actualBytes) },
  });
  await settleStorageReservation(actor.tenantId, session.declaredBytes, BigInt(actualBytes));
  await audit({
    ...auditFields(actor),
    action: "library.upload_complete",
    targetType: "LibraryItem",
    targetId: item.id,
    after: { name: item.name, sizeBytes: actualBytes, parts: session.totalParts },
  });

  // Video and audio go to the media-worker. Never fails the upload.
  const queued = await enqueueMediaJob(item).catch((err) => {
    logger.error({ err, itemId: item.id }, "media_enqueue_failed");
    return false;
  });
  return { item, queued: Boolean(queued), replay: false };
}

// ───────────────────────────── Folders ─────────────────────────────

export const FolderCreateInput = z.object({
  name: z.string().min(1).max(200),
  parentId: z.string().min(1).nullable().optional(),
});

export async function createFolder(actor: ServiceActor, input: z.infer<typeof FolderCreateInput>) {
  const body = FolderCreateInput.parse(input);
  if (body.parentId) {
    const parent = await prisma.libraryFolder.findFirst({ where: { id: body.parentId, tenantId: actor.tenantId } });
    if (!parent) throw new DomainError(400, "invalid_parent", "Parent folder not found.");
  }
  return prisma.libraryFolder.create({
    data: { tenantId: actor.tenantId, name: body.name, parentId: body.parentId ?? null },
  });
}

// ───────────────────────────── Items ─────────────────────────────

export const ItemPatchInput = z.object({
  title: z.string().max(300).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  folderId: z.string().min(1).nullable().optional(),
  name: z.string().min(1).max(300).optional(),
});

export async function findItem(tenantId: string, id: string) {
  const item = await prisma.libraryItem.findFirst({ where: { id, tenantId } });
  if (!item) throw new DomainError(404, "not_found", "Library item not found.");
  return item;
}

export async function updateItem(actor: ServiceActor, id: string, input: z.infer<typeof ItemPatchInput>) {
  const body = ItemPatchInput.parse(input);
  await findItem(actor.tenantId, id);
  await assertFolder(actor.tenantId, body.folderId);
  return prisma.libraryItem.update({
    where: { id },
    data: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.title !== undefined ? { title: trimmed(body.title) } : {}),
      ...(body.description !== undefined ? { description: trimmed(body.description) } : {}),
      ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
    },
  });
}

/** (Re)process a video or audio item; supersedes any queued or running job. */
export async function reprocessItem(actor: ServiceActor, id: string) {
  const item = await prisma.libraryItem.findFirst({
    where: { id, tenantId: actor.tenantId },
    select: { id: true, tenantId: true, mediaKind: true, contentType: true, name: true },
  });
  if (!item) throw new DomainError(404, "not_found", "Library item not found.");
  if (!mediaProcessingEnabled()) {
    throw new DomainError(503, "processing_unavailable", "Video processing isn't set up on this server.");
  }
  const kind = resolveMediaKind(item);
  if (!jobKindFor(kind)) throw new DomainError(400, "not_processable", "Only video and audio files are processed.");
  if (kind !== item.mediaKind) await prisma.libraryItem.update({ where: { id }, data: { mediaKind: kind } });
  await enqueueMediaJob({ ...item, mediaKind: kind });
  return { processingStatus: "QUEUED" as const };
}

// ───────────────────────────── Subtitle tracks ─────────────────────────────

const MAX_TRACKS = 20;

export const TrackCreateInput = z.object({
  /** WebVTT or SRT text. */
  content: z.string().min(1),
  format: z.enum(["vtt", "srt"]).default("vtt"),
  lang: z.string().min(2).max(35),
  label: z.string().min(1).max(80),
  kind: z.enum(["SUBTITLES", "CAPTIONS"]).default("CAPTIONS"),
  isDefault: z.boolean().optional(),
});

export async function addTrackFromText(actor: ServiceActor, itemId: string, input: z.input<typeof TrackCreateInput>) {
  const body = TrackCreateInput.parse(input);
  if (!s3Configured()) throw new DomainError(503, "storage_unconfigured", "Object storage is not configured.");
  const item = await prisma.libraryItem.findFirst({
    where: { id: itemId, tenantId: actor.tenantId },
    select: { id: true, mediaKind: true, contentType: true, name: true, _count: { select: { tracks: true } } },
  });
  if (!item) throw new DomainError(404, "not_found", "Library item not found.");
  if (resolveMediaKind(item) !== "VIDEO") throw new DomainError(400, "not_video", "Subtitles can only be added to videos.");
  if (item._count.tracks >= MAX_TRACKS) {
    throw new DomainError(400, "too_many_tracks", `A video can have at most ${MAX_TRACKS} subtitle tracks.`);
  }
  if (Buffer.byteLength(body.content, "utf8") > MAX_SUBTITLE_BYTES) {
    throw new DomainError(400, "file_too_large", "Subtitle files must be 2 MB or smaller.");
  }
  if (!isLanguageTag(body.lang)) throw new DomainError(400, "bad_lang", "lang must be a language tag such as en or en-GB.");

  let vtt: string;
  try {
    vtt = toWebVtt(body.content, `captions.${body.format}`);
  } catch (err) {
    throw new DomainError(400, "bad_subtitles", err instanceof Error ? err.message : "Unreadable subtitle file.");
  }
  const bytes = Buffer.from(vtt, "utf8");
  await assertStorageQuota(actor.tenantId, bytes.length);
  const key = `${outputPrefixFor(actor.tenantId, itemId)}tracks/${body.lang}-${randomBytes(6).toString("hex")}.vtt`;
  await putObjectBuffer({ key, body: bytes, contentType: "text/vtt; charset=utf-8" });
  await recordStorageDelta(actor.tenantId, BigInt(bytes.length));

  const first = item._count.tracks === 0;
  if (body.isDefault) await prisma.libraryItemTrack.updateMany({ where: { itemId }, data: { isDefault: false } });
  return prisma.libraryItemTrack.create({
    data: {
      tenantId: actor.tenantId,
      itemId,
      kind: body.kind,
      lang: body.lang,
      label: body.label,
      key,
      isDefault: Boolean(body.isDefault) || first,
    },
    select: { id: true, kind: true, lang: true, label: true, isDefault: true, createdAt: true },
  });
}
