import { createHash, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { DomainError } from "@/lib/api/errors";

/**
 * Gate for /api/internal/media/*. The media-worker presents the shared
 * MEDIA_WORKER_TOKEN as a bearer token.
 *
 * With no token configured the routes do not exist (404) rather than answering
 * 401 — there is nothing to authenticate against, and a 401 would advertise an
 * endpoint that cannot be used. Comparison is over SHA-256 digests so the
 * constant-time compare never sees inputs of different lengths.
 */
export function requireMediaWorker(request: Request): void {
  const expected = env.MEDIA_WORKER_TOKEN;
  if (!expected) throw new DomainError(404, "not_found", "Not found.");

  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  if (!presented || !timingSafeEqual(a, b)) {
    throw new DomainError(401, "unauthorized", "Invalid worker token.");
  }
}
