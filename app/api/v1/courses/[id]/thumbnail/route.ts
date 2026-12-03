import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { createPresignedUpload, isAllowedUploadType, MAX_ASSET_BYTES, s3Configured } from "@/lib/storage/s3";
import { assertStorageQuota } from "@/lib/storage/quota";
import { ThumbnailUploadBody } from "@/lib/api/v1/content";
import { findCourse } from "@/lib/courses/service";

/**
 * POST /api/v1/courses/{id}/thumbnail — a presigned PUT for the course image.
 * PUT the file to `url` with the returned headers, then PATCH the course with
 * `thumbnailKey: key`.
 */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(ThumbnailUploadBody);
  const course = await findCourse(ctx.tenantId, ctx.params.id);
  if (!s3Configured()) throw new DomainError(503, "storage_unconfigured", "Object storage is not configured.");
  if (!isAllowedUploadType(body.contentType, "course_thumbnail")) throw new DomainError(400, "bad_type", "Unsupported image type.");
  if (body.contentLength > MAX_ASSET_BYTES.course_thumbnail) {
    throw new DomainError(400, "file_too_large", `Thumbnails must be ${Math.floor(MAX_ASSET_BYTES.course_thumbnail / 1024 / 1024)} MB or smaller.`);
  }
  await assertStorageQuota(ctx.tenantId, body.contentLength);
  const presigned = await createPresignedUpload({
    tenantId: ctx.tenantId,
    contentType: body.contentType,
    kind: "course_thumbnail",
    contentLength: body.contentLength,
    courseId: course.id,
  });
  return {
    data: { url: presigned.url, key: presigned.key, headers: { "content-type": body.contentType } },
    status: 201,
  };
});
