import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import * as out from "@/lib/api/v1/serialize";
import { apiKeyActor } from "@/lib/courses/actor";
import { deleteProgramme, programmeCourses, ProgrammePatchInput, updateProgramme } from "@/lib/programmes/service";

/** GET /api/v1/programmes/{id} — with its courses in order. */
export const GET = apiRoute<{ id: string }>({ scope: "courses:read" }, async (ctx) => {
  const p = await prisma.programme.findFirst({ where: { id: ctx.params.id, tenantId: ctx.tenantId } });
  if (!p) throw new DomainError(404, "not_found", "Programme not found.");
  const courses = await prisma.programmeCourse.findMany({
    where: { tenantId: ctx.tenantId, programmeId: p.id },
    orderBy: { sortOrder: "asc" },
    select: { courseId: true, required: true, sortOrder: true, groupLabel: true },
  });
  return { data: out.programme(p, courses) };
});

/** PATCH /api/v1/programmes/{id} */
export const PATCH = apiRoute<{ id: string }>({ scope: "programmes:write" }, async (ctx) => {
  const body = ctx.json(ProgrammePatchInput);
  const programme = await updateProgramme(apiKeyActor(ctx), ctx.params.id, body);
  return { data: out.programme(programme, await programmeCourses(ctx.tenantId, programme.id)) };
});

/** DELETE /api/v1/programmes/{id} — the courses themselves are kept. */
export const DELETE = apiRoute<{ id: string }>({ scope: "programmes:write" }, async (ctx) => {
  await deleteProgramme(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
