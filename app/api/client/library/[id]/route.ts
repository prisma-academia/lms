import { prisma } from "@/lib/db/client";
import { requireClientActor } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { s3Configured } from "@/lib/storage/s3";
import { resolveItemAccess } from "@/lib/library/access";
import { buildPlaybackUrls, PLAYBACK_ITEM_SELECT } from "@/lib/media/playback";

/**
 * One library item for the learner, with playback URLs when they may open it.
 *
 * Every URL is short-lived and signed (lib/media/playback.ts): the bucket does
 * not serve library objects publicly, so a copied link stops working within
 * hours instead of being a permanent grant. This is NOT DRM, and the product
 * copy should not imply that it is. The player calls this route again
 * (`refreshUrl`) when its URLs lapse mid-session.
 */

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireClientActor();
    const { id } = await ctx.params;

    const access = await resolveItemAccess(actor, id);

    const item = await prisma.libraryItem.findFirst({
      where: { id },
      include: {
        folder: { select: { id: true, name: true } },
        tags: { include: { tag: { select: { id: true, name: true } } } },
        progress: {
          where: { clientId: actor.clientId },
          select: { positionSeconds: true, completed: true, watchedSeconds: true },
        },
        tracks: PLAYBACK_ITEM_SELECT.tracks,
      },
    });
    if (!item) throw new DomainError(404, "not_found", "That item is not available.");

    const base = {
      id: item.id,
      name: item.name,
      title: item.title,
      description: item.description,
      mediaKind: item.mediaKind,
      contentType: item.contentType,
      sizeBytes: Number(item.sizeBytes),
      durationSeconds: item.durationSeconds,
      width: item.width,
      height: item.height,
      peaks: item.peaksJson as number[] | null,
      folder: item.folder,
      tags: item.tags.map((t) => t.tag),
      isFree: item.isFree,
      priceCents: item.priceCents,
      currency: item.currency,
      createdAt: item.createdAt.toISOString(),
    };

    if (!access.allowed) {
      // 200 with a locked payload rather than 403: the learner is allowed to
      // KNOW about a purchasable item, and the page needs its title and price
      // to render a meaningful paywall.
      return ok({
        item: base,
        access: {
          state: access.purchasable ? "locked-paid" : "locked-assign",
          purchasable: access.purchasable,
          priceCents: access.priceCents,
          currency: access.currency,
        },
        playbackUrl: null,
        posterUrl: null,
      });
    }

    if (!s3Configured()) {
      throw new DomainError(503, "storage_unconfigured", "Media storage is not configured.");
    }

    const urls = await buildPlaybackUrls(item, {
      canDownload: access.canDownload,
      refreshUrl: `/api/client/library/${item.id}`,
      progressUrl: `/api/client/library/${item.id}/progress`,
    });

    return ok({
      item: base,
      access: { state: "open", via: access.via, canDownload: access.canDownload },
      ...urls,
      progress: item.progress[0]
        ? {
            positionSeconds: item.progress[0].positionSeconds,
            completed: item.progress[0].completed,
            watchedSeconds: item.progress[0].watchedSeconds,
          }
        : null,
    });
  } catch (e) {
    return handleError(e);
  }
}
