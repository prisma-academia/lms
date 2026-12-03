import { apiRoute } from "@/lib/api/v1/route";
import { createUploadSession, presignParts, UploadCreateInput } from "@/lib/library/service";
import { apiKeyActor } from "@/lib/courses/actor";
import { uploadSessionOut } from "@/lib/api/v1/content";

/**
 * POST /api/v1/library/uploads — start a multipart upload. The response holds
 * presigned PUT URLs for up to the first 100 parts; ask /parts for more.
 */
export const POST = apiRoute({ scope: "library:write" }, async (ctx) => {
  const body = ctx.json(UploadCreateInput);
  const session = await createUploadSession(apiKeyActor(ctx), body);
  const { parts } = await presignParts(ctx.tenantId, session.id);
  return { data: uploadSessionOut(session, parts), status: 201 };
});
