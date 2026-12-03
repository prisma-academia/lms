import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { trackOut } from "@/lib/api/v1/content";
import { addTrackFromText, findItem, TrackCreateInput } from "@/lib/library/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/library/items/{id}/tracks — subtitle / caption tracks. */
export const GET = apiRoute<{ id: string }>({ scope: "library:read" }, async (ctx) => {
  await findItem(ctx.tenantId, ctx.params.id);
  const rows = await prisma.libraryItemTrack.findMany({
    where: { tenantId: ctx.tenantId, itemId: ctx.params.id },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
  return { data: rows.map(trackOut) };
});

/** POST /api/v1/library/items/{id}/tracks — WebVTT or SRT text; SRT is converted. */
export const POST = apiRoute<{ id: string }>({ scope: "library:write" }, async (ctx) => {
  const track = await addTrackFromText(apiKeyActor(ctx), ctx.params.id, ctx.json(TrackCreateInput));
  return { data: trackOut(track), status: 201 };
});
