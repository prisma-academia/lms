import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { deleteObject } from "@/lib/storage/s3";
import { isLanguageTag } from "@/lib/media/subtitles";

const PatchBody = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  lang: z.string().trim().refine(isLanguageTag, "Unknown language code.").optional(),
  isDefault: z.boolean().optional(),
});

async function loadTrack(tenantId: string, itemId: string, trackId: string) {
  const track = await prisma.libraryItemTrack.findFirst({ where: { id: trackId, itemId, tenantId } });
  if (!track) throw new DomainError(404, "not_found", "Subtitle track not found.");
  return track;
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string; trackId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id, trackId } = await ctx.params;
    const body = PatchBody.parse(await request.json());
    await loadTrack(actor.tenantId, id, trackId);

    // One default per video: the player opens with it switched on.
    if (body.isDefault) {
      await prisma.libraryItemTrack.updateMany({ where: { itemId: id }, data: { isDefault: false } });
    }
    const track = await prisma.libraryItemTrack.update({
      where: { id: trackId },
      data: body,
      select: { id: true, kind: true, lang: true, label: true, isDefault: true, createdAt: true },
    });
    return ok({ track });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string; trackId: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id, trackId } = await ctx.params;
    const track = await loadTrack(actor.tenantId, id, trackId);
    await prisma.libraryItemTrack.delete({ where: { id: trackId } });
    // Bytes are tiny; the hourly reconcile re-measures usage from the bucket.
    await deleteObject(track.key).catch(() => {});
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
