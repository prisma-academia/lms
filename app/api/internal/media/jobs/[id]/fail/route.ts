import { z } from "zod";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireMediaWorker } from "@/lib/media/worker-auth";
import { failJob } from "@/lib/media/jobs";

const Body = z.object({
  workerId: z.string().min(1).max(200),
  error: z.string().min(1).max(4000),
  /** false for problems with the input itself, which no retry can fix. */
  retryable: z.boolean(),
});

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireMediaWorker(request);
    const { id } = await ctx.params;
    const body = Body.parse(await request.json());
    const r = await failJob(id, body.workerId, body.error, body.retryable);
    if (!r.accepted) throw new DomainError(409, "lease_lost", "This job is no longer yours.");
    return ok({ willRetry: r.willRetry, nextAttemptAt: r.nextAttemptAt?.toISOString() ?? null });
  } catch (e) {
    return handleError(e);
  }
}
