import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { presignUploadPart } from "@/lib/storage/s3";

const PART_URL_TTL_SECONDS = 60 * 60;

/**
 * Idle allowance a recorded part buys the session (same 24 h the create route
 * starts it with). Without it the deadline was fixed at creation, so a slow
 * 2 GB upload paused overnight expired mid-transfer however active it was.
 */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Hard ceiling, from creation. The bucket's AbortIncompleteMultipartUpload
 * lifecycle rule discards the S3 side after 7 days, so a session must never
 * outlive it.
 */
const MAX_SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** Presigned URLs are issued in windows so one round trip covers several parts. */
const PresignBody = z.object({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).min(1).max(32),
});

const RecordBody = z.object({
  partNumber: z.number().int().min(1).max(10_000),
  etag: z.string().min(1).max(200),
  sizeBytes: z.number().int().positive(),
});

async function loadPendingSession(tenantId: string, id: string) {
  const session = await prisma.libraryUpload.findFirst({ where: { id, tenantId } });
  if (!session) throw new DomainError(404, "not_found", "Upload session not found.");
  if (session.status !== "PENDING") {
    throw new DomainError(409, "session_closed", "This upload is no longer active.");
  }
  if (session.expiresAt.getTime() < Date.now()) {
    throw new DomainError(410, "session_expired", "This upload expired. Start it again.");
  }
  return session;
}

/** Presign a batch of parts. */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id } = await ctx.params;
    const { partNumbers } = PresignBody.parse(await request.json());
    const session = await loadPendingSession(actor.tenantId, id);

    // Clients presign a fixed-size window ahead of the part they need, so the
    // tail of that window routinely runs past the last part. Trimming is the
    // right response — rejecting the batch would fail every upload smaller than
    // one window. Only a request with nothing usable in it is an error.
    const wanted = [...new Set(partNumbers)].filter((n) => n <= session.totalParts);
    if (wanted.length === 0) {
      throw new DomainError(
        400,
        "bad_part",
        `This upload has ${session.totalParts} part(s); none of the requested parts exist.`
      );
    }

    const urls = await Promise.all(
      wanted.map(async (partNumber) => ({
        partNumber,
        url: await presignUploadPart({
          key: session.key,
          uploadId: session.uploadId,
          partNumber,
          expiresIn: PART_URL_TTL_SECONDS,
        }),
      }))
    );

    return ok({ parts: urls, expiresInSeconds: PART_URL_TTL_SECONDS });
  } catch (e) {
    return handleError(e);
  }
}

/** Record a landed part's ETag. Idempotent — a retried part overwrites cleanly. */
export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id } = await ctx.params;
    const body = RecordBody.parse(await request.json());
    const session = await loadPendingSession(actor.tenantId, id);

    if (body.partNumber > session.totalParts) {
      throw new DomainError(400, "bad_part", "Part number is beyond this upload's part count.");
    }

    const existing = await prisma.libraryUploadPart.findUnique({
      where: { uploadId_partNumber: { uploadId: session.id, partNumber: body.partNumber } },
    });

    await prisma.libraryUploadPart.upsert({
      where: { uploadId_partNumber: { uploadId: session.id, partNumber: body.partNumber } },
      create: {
        tenantId: actor.tenantId,
        uploadId: session.id,
        partNumber: body.partNumber,
        etag: body.etag,
        sizeBytes: body.sizeBytes,
      },
      update: { etag: body.etag, sizeBytes: body.sizeBytes },
    });

    // Progress only — the committed size comes from HeadObject at completion.
    // Re-recording a part must not double-count it.
    const delta = BigInt(body.sizeBytes - (existing?.sizeBytes ?? 0));
    const expiresAt = new Date(
      Math.min(Date.now() + SESSION_TTL_MS, session.createdAt.getTime() + MAX_SESSION_LIFETIME_MS)
    );
    await prisma.libraryUpload.update({
      where: { id: session.id },
      data: {
        uploadedBytes: { increment: delta },
        // Never pulled earlier than it already is.
        ...(expiresAt > session.expiresAt ? { expiresAt } : {}),
      },
    });

    return ok({ recorded: true });
  } catch (e) {
    return handleError(e);
  }
}
