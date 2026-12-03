import { apiRoute } from "@/lib/api/v1/route";
import { moduleOut } from "@/lib/api/v1/content";
import { deleteModule, ModulePatchInput, updateModule } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

type P = { id: string; moduleId: string };

/** PATCH /api/v1/courses/{id}/modules/{moduleId} */
export const PATCH = apiRoute<P>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(ModulePatchInput);
  const group = await updateModule(apiKeyActor(ctx), ctx.params.id, ctx.params.moduleId, body);
  return { data: moduleOut(group) };
});

/** DELETE /api/v1/courses/{id}/modules/{moduleId} — its lessons stay, detached from any module. */
export const DELETE = apiRoute<P>({ scope: "courses:write" }, async (ctx) => {
  await deleteModule(apiKeyActor(ctx), ctx.params.id, ctx.params.moduleId);
  return { data: { id: ctx.params.moduleId, deleted: true } };
});
