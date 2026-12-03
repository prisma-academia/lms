import { apiRoute } from "@/lib/api/v1/route";
import { completeUploadSession, UploadCompleteInput } from "@/lib/library/service";
import { libraryItemOut } from "@/lib/api/v1/content";
import { apiKeyActor } from "@/lib/courses/actor";

/**
 * POST /api/v1/library/uploads/{id}/complete — after every part is PUT. Video
 * and audio are queued for HLS processing; poll GET /library/items/{id}.
 */
export const POST = apiRoute<{ id: string }>({ scope: "library:write" }, async (ctx) => {
  const { item, queued, replay } = await completeUploadSession(apiKeyActor(ctx), ctx.params.id, ctx.json(UploadCompleteInput));
  const data = libraryItemOut({ ...item, processingStatus: queued ? "QUEUED" : item.processingStatus });
  return { data, status: replay ? 200 : 201 };
});
