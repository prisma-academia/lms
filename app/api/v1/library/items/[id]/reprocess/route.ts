import { apiRoute } from "@/lib/api/v1/route";
import { reprocessItem } from "@/lib/library/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** POST /api/v1/library/items/{id}/reprocess — retry a FAILED video or audio item. */
export const POST = apiRoute<{ id: string }>({ scope: "library:write" }, async (ctx) => {
  return { data: await reprocessItem(apiKeyActor(ctx), ctx.params.id) };
});
