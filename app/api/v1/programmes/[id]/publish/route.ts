import { apiRoute } from "@/lib/api/v1/route";
import * as out from "@/lib/api/v1/serialize";
import { apiKeyActor } from "@/lib/courses/actor";
import { programmeCourses, updateProgramme } from "@/lib/programmes/service";

/** POST /api/v1/programmes/{id}/publish */
export const POST = apiRoute<{ id: string }>({ scope: "programmes:write" }, async (ctx) => {
  const programme = await updateProgramme(apiKeyActor(ctx), ctx.params.id, { status: "PUBLISHED" });
  return { data: out.programme(programme, await programmeCourses(ctx.tenantId, programme.id)) };
});
