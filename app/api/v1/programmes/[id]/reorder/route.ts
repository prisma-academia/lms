import { apiRoute } from "@/lib/api/v1/route";
import * as out from "@/lib/api/v1/serialize";
import { apiKeyActor } from "@/lib/courses/actor";
import { findProgramme, programmeCourses, ProgrammeReorderInput, reorderProgrammeCourses } from "@/lib/programmes/service";

/** POST /api/v1/programmes/{id}/reorder */
export const POST = apiRoute<{ id: string }>({ scope: "programmes:write" }, async (ctx) => {
  const body = ctx.json(ProgrammeReorderInput);
  await reorderProgrammeCourses(apiKeyActor(ctx), ctx.params.id, body);
  const programme = await findProgramme(ctx.tenantId, ctx.params.id);
  return { data: out.programme(programme, await programmeCourses(ctx.tenantId, programme.id)) };
});
