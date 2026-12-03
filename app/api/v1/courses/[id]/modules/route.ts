import { apiRoute } from "@/lib/api/v1/route";
import { moduleOut } from "@/lib/api/v1/content";
import { createModule, findCourse, listModules, ModuleCreateInput } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/courses/{id}/modules */
export const GET = apiRoute<{ id: string }>({ scope: "courses:read" }, async (ctx) => {
  await findCourse(ctx.tenantId, ctx.params.id);
  const rows = await listModules(ctx.tenantId, ctx.params.id);
  return { data: rows.map(moduleOut) };
});

/** POST /api/v1/courses/{id}/modules */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(ModuleCreateInput);
  const group = await createModule(apiKeyActor(ctx), ctx.params.id, body);
  return { data: moduleOut(group), status: 201 };
});
