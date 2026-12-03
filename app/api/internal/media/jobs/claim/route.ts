import { z } from "zod";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireMediaWorker } from "@/lib/media/worker-auth";
import { claimNextJob, JOB_KINDS } from "@/lib/media/jobs";

/** The media-worker asks for its next job. `job: null` = nothing due. See docs/media-pipeline.md. */
const Body = z.object({
  workerId: z.string().min(1).max(200),
  kinds: z.array(z.enum(["VIDEO_HLS", "AUDIO_PROBE", "INGEST_URL"])).min(1).default([...JOB_KINDS]),
});

export async function POST(request: Request) {
  try {
    requireMediaWorker(request);
    const body = Body.parse(await request.json());
    const job = await claimNextJob(body.workerId, body.kinds);
    return ok({ job });
  } catch (e) {
    return handleError(e);
  }
}
