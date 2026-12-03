import { apiRoute } from "@/lib/api/v1/route";
import { courseReadiness } from "@/lib/courses/service";

/** GET /api/v1/courses/{id}/readiness — what still blocks publishing. */
export const GET = apiRoute<{ id: string }>({ scope: "courses:read" }, async (ctx) => {
  return { data: await courseReadiness(ctx.tenantId, ctx.params.id) };
});
