import { apiRoute } from "@/lib/api/v1/route";
import { libraryItemOut } from "@/lib/api/v1/content";
import { importMediaFromUrl, ImportMediaFromUrlInput } from "@/lib/media/ingest";
import { audit } from "@/lib/auth/audit";

/**
 * POST /api/v1/library/imports — fetch a public video/audio file by URL into
 * the library, then process it like an upload. Not for YouTube/Vimeo pages:
 * use a VIDEO_URL lesson for those.
 */
export const POST = apiRoute({ scope: "library:write" }, async (ctx) => {
  const body = ctx.json(ImportMediaFromUrlInput);
  const item = await importMediaFromUrl({
    tenantId: ctx.tenantId,
    actorUserId: null,
    url: body.url,
    title: body.title,
    folderId: body.folderId ?? null,
    description: body.description ?? null,
  });
  await audit({
    ...ctx.auditActor,
    action: "library.import_url",
    targetType: "LibraryItem",
    targetId: item.id,
    after: { url: body.url, title: body.title },
  });
  return { data: libraryItemOut(item), status: 202 };
});
