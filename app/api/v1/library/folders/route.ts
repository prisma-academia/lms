import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { createFolder, FolderCreateInput } from "@/lib/library/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/library/folders */
export const GET = apiRoute({ scope: "library:read" }, async (ctx) => {
  const rows = await prisma.libraryFolder.findMany({
    where: { tenantId: ctx.tenantId },
    orderBy: { name: "asc" },
    include: { _count: { select: { items: true } } },
  });
  return { data: rows.map((f) => ({ id: f.id, name: f.name, parentId: f.parentId, itemCount: f._count.items })) };
});

/** POST /api/v1/library/folders */
export const POST = apiRoute({ scope: "library:write" }, async (ctx) => {
  const f = await createFolder(apiKeyActor(ctx), ctx.json(FolderCreateInput));
  return { data: { id: f.id, name: f.name, parentId: f.parentId, itemCount: 0 }, status: 201 };
});
