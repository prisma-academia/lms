import { apiRoute } from "@/lib/api/v1/route";
import { SectionReorder } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { sectionDTOs } from "@/lib/exams/admin";
import { reorderExamSections } from "@/lib/exams/service";

/** POST /api/v1/exams/{id}/reorder — set the order of the exam's sections. */
export const POST = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const { sectionIds } = ctx.json(SectionReorder);
  await reorderExamSections(apiKeyActor(ctx), ctx.params.id, { ids: sectionIds });
  return { data: await sectionDTOs(ctx.params.id) };
});
