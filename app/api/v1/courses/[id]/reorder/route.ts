import { apiRoute } from "@/lib/api/v1/route";
import { reorderCourse, ReorderInput } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** POST /api/v1/courses/{id}/reorder — set module and/or lesson order from id lists. */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(ReorderInput);
  await reorderCourse(apiKeyActor(ctx), ctx.params.id, body);
  return { data: { reordered: true } };
});
