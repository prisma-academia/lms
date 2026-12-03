import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { apiKeyActor } from "@/lib/courses/actor";
import { sectionDTOs } from "@/lib/exams/admin";
import { deleteExamSection, SectionPatchInput, updateExamSection } from "@/lib/exams/service";

type P = { id: string; sectionId: string };

/** PATCH /api/v1/exams/{id}/sections/{sectionId} — wording any time; timing, shuffle and pools only before anyone sits it. */
export const PATCH = apiRoute<P>({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(SectionPatchInput);
  await updateExamSection(apiKeyActor(ctx), ctx.params.id, ctx.params.sectionId, body);
  const dto = (await sectionDTOs(ctx.params.id)).find((s) => s.id === ctx.params.sectionId);
  if (!dto) throw new DomainError(404, "not_found", "Section not found.");
  return { data: dto };
});

/** DELETE /api/v1/exams/{id}/sections/{sectionId} — an exam keeps at least one section. */
export const DELETE = apiRoute<P>({ scope: "exams:write" }, async (ctx) => {
  await deleteExamSection(apiKeyActor(ctx), ctx.params.id, ctx.params.sectionId);
  return { data: { id: ctx.params.sectionId, deleted: true } };
});
