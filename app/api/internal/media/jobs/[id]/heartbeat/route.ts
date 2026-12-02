import { z } from "zod";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireMediaWorker } from "@/lib/media/worker-auth";
import { heartbeatJob, LEASE_SECONDS } from "@/lib/media/jobs";

/** Extend the lease. 409 = this worker no longer owns the job and must stop. */
const Body = z.object({
  workerId: z.string().min(1).max(200),
  progress: z.number().min(0).max(100).nullable().optional(),
});

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireMediaWorker(request);
    const { id } = await ctx.params;
    const body = Body.parse(await request.json());
    const owned = await heartbeatJob(id, body.workerId, body.progress ?? null);
    if (!owned) throw new DomainError(409, "lease_lost", "This job is no longer yours.");
    return ok({ leaseSeconds: LEASE_SECONDS });
  } catch (e) {
    return handleError(e);
  }
}
