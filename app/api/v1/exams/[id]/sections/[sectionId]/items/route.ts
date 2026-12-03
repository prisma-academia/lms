import { apiRoute } from "@/lib/api/v1/route";
import { apiKeyActor } from "@/lib/courses/actor";
import { addExamSectionItems, SectionItemsInput, setExamSectionItems } from "@/lib/exams/service";

type P = { id: string; sectionId: string };

/** PUT /api/v1/exams/{id}/sections/{sectionId}/items — replace the section's hand-placed questions, in order. */
export const PUT = apiRoute<P>({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(SectionItemsInput);
  const count = await setExamSectionItems(apiKeyActor(ctx), ctx.params.id, ctx.params.sectionId, body);
  return { data: { count } };
});

/** POST /api/v1/exams/{id}/sections/{sectionId}/items — append bank questions to the section. */
export const POST = apiRoute<P>({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(SectionItemsInput);
  const r = await addExamSectionItems(apiKeyActor(ctx), ctx.params.id, ctx.params.sectionId, body);
  return { data: { count: r.count, added: r.added } };
});
