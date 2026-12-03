import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { libraryItemOut, LibraryItemListQuery } from "@/lib/api/v1/content";

/** GET /api/v1/library/items */
export const GET = apiRoute({ scope: "library:read" }, async (ctx) => {
  const q = ctx.query(LibraryItemListQuery);
  const rows = await prisma.libraryItem.findMany({
    where: {
      tenantId: ctx.tenantId,
      ...sinceFilter(q, "updatedAt"),
      ...(q.folder_id ? { folderId: q.folder_id } : {}),
      ...(q.media_kind ? { mediaKind: q.media_kind } : {}),
      ...(q.processing_status ? { processingStatus: q.processing_status } : {}),
      ...(q.q
        ? { OR: [{ name: { contains: q.q, mode: "insensitive" as const } }, { title: { contains: q.q, mode: "insensitive" as const } }] }
        : {}),
    },
    include: { _count: { select: { tracks: true } } },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, libraryItemOut);
});
