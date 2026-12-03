import { z } from "zod";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireMediaWorker } from "@/lib/media/worker-auth";
import { completeJob } from "@/lib/media/jobs";

const Key = z.string().min(1).max(1024);

const ProcessResult = z.object({
  durationSeconds: z.number().min(0).max(7 * 24 * 3600).nullable(),
  width: z.number().int().min(0).max(100_000).nullable(),
  height: z.number().int().min(0).max(100_000).nullable(),
  posterKey: Key.nullable(),
  hlsMasterKey: Key.nullable(),
  renditions: z
    .array(
      z.object({
        name: z.string().min(1).max(32),
        width: z.number().int().min(0).max(100_000),
        height: z.number().int().min(0).max(100_000),
        bandwidth: z.number().int().min(0),
        playlistKey: Key,
      })
    )
    .max(8)
    .default([]),
  derivedBytes: z.number().min(0),
  peaks: z.array(z.number().min(0).max(1)).max(4000).nullable().optional(),
});

/** INGEST_URL: the object the worker wrote to the item's key. */
const IngestResult = z
  .object({
    sizeBytes: z.number().int().min(1),
    contentType: z.string().min(1).max(200),
  })
  .strict();

const Body = z.object({
  workerId: z.string().min(1).max(200),
  result: z.union([IngestResult, ProcessResult]),
});

/** The worker finished. 409 = not its job any more; it should clean up what it wrote. */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireMediaWorker(request);
    const { id } = await ctx.params;
    const body = Body.parse(await request.json());
    const accepted = await completeJob(id, body.workerId, body.result);
    if (!accepted) throw new DomainError(409, "lease_lost", "This job is no longer yours.");
    return ok({ completed: true });
  } catch (e) {
    return handleError(e);
  }
}
