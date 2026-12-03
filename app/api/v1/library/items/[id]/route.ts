import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { libraryItemOut } from "@/lib/api/v1/content";
import { ItemPatchInput, updateItem } from "@/lib/library/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/library/items/{id} — includes processing status; poll until READY. */
export const GET = apiRoute<{ id: string }>({ scope: "library:read" }, async (ctx) => {
  const item = await prisma.libraryItem.findFirst({
    where: { id: ctx.params.id, tenantId: ctx.tenantId },
    include: { _count: { select: { tracks: true } } },
  });
  if (!item) throw new DomainError(404, "not_found", "Library item not found.");
  return { data: libraryItemOut(item) };
});

/** PATCH /api/v1/library/items/{id} — name, title, description, folder. */
export const PATCH = apiRoute<{ id: string }>({ scope: "library:write" }, async (ctx) => {
  const item = await updateItem(apiKeyActor(ctx), ctx.params.id, ctx.json(ItemPatchInput));
  return { data: libraryItemOut(item) };
});
