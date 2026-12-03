import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { apiKeyActor } from "@/lib/courses/actor";
import { findExam, sectionDTOs } from "@/lib/exams/admin";
import { createExamSection, SectionCreateInput } from "@/lib/exams/service";

/**
 * GET /api/v1/exams/{id}/sections — the paper: sections, random-pool rules
 * and hand-placed questions (prompts, not answer keys). Authoring keys only.
 */
export const GET = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  await findExam(ctx.tenantId, ctx.params.id);
  return { data: await sectionDTOs(ctx.params.id) };
});

/** POST /api/v1/exams/{id}/sections */
export const POST = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const body = ctx.json(SectionCreateInput);
  const section = await createExamSection(apiKeyActor(ctx), ctx.params.id, body);
  const dto = (await sectionDTOs(ctx.params.id)).find((s) => s.id === section.id);
  if (!dto) throw new DomainError(404, "not_found", "Section not found.");
  return { data: dto, status: 201 };
});
