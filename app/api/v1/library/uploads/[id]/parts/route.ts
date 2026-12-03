import { apiRoute } from "@/lib/api/v1/route";
import { presignParts } from "@/lib/library/service";
import { PresignPartsBody, uploadSessionOut } from "@/lib/api/v1/content";

/** POST /api/v1/library/uploads/{id}/parts — fresh presigned URLs for specific parts. */
export const POST = apiRoute<{ id: string }>({ scope: "library:write" }, async (ctx) => {
  const { partNumbers } = ctx.json(PresignPartsBody);
  const { session, parts } = await presignParts(ctx.tenantId, ctx.params.id, partNumbers);
  return { data: uploadSessionOut(session, parts) };
});
