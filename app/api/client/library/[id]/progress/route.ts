import { prisma } from "@/lib/db/client";
import { requireClientActor } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrfHeaderOrBody } from "@/lib/api/csrf-guard";
import { resolveItemAccess } from "@/lib/library/access";
import { WatchReportBody, recordLibraryWatch } from "@/lib/media/progress";

/**
 * Watch reports from the learner library's player. Progress merges watched
 * ranges server-side (lib/media/progress.ts); the client can no longer simply
 * declare an item completed.
 *
 * PUT from the player; POST is accepted too because unload-time reports may
 * arrive as beacons, which can only POST (they used to 405 here).
 */
async function handle(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const report = WatchReportBody.parse(await request.json());
    await requireCsrfHeaderOrBody(request, report.csrfToken);
    const actor = await requireClientActor();
    const { id } = await ctx.params;

    // Progress on something the learner cannot open would let anyone probe for
    // item existence and accumulate rows against arbitrary ids.
    const access = await resolveItemAccess(actor, id);
    if (!access.allowed) throw new DomainError(403, "not_entitled", "You do not have access to this item.");

    const item = await prisma.libraryItem.findFirst({ where: { id }, select: { durationSeconds: true } });
    if (!item) throw new DomainError(404, "not_found", "That item is not available.");

    const state = await recordLibraryWatch({
      tenantId: actor.tenantId,
      clientId: actor.clientId,
      itemId: id,
      itemDurationSeconds: item.durationSeconds,
      report,
    });
    return ok(state);
  } catch (e) {
    return handleError(e);
  }
}

export const PUT = handle;
export const POST = handle;
