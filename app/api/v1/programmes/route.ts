import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { ProgrammeListQuery } from "@/lib/api/v1/schemas";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import * as out from "@/lib/api/v1/serialize";
import { apiKeyActor } from "@/lib/courses/actor";
import { createProgramme, ProgrammeCreateInput } from "@/lib/programmes/service";

/** GET /api/v1/programmes */
export const GET = apiRoute({ scope: "courses:read" }, async (ctx) => {
  const q = ctx.query(ProgrammeListQuery);
  const rows = await prisma.programme.findMany({
    where: { tenantId: ctx.tenantId, ...sinceFilter(q, "updatedAt"), ...(q.status ? { status: q.status } : {}) },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, (p) => out.programme(p));
});

/** POST /api/v1/programmes — a DRAFT programme with no courses yet. */
export const POST = apiRoute({ scope: "programmes:write" }, async (ctx) => {
  const body = ctx.json(ProgrammeCreateInput);
  const programme = await createProgramme(apiKeyActor(ctx), body);
  return { data: out.programme(programme, []), status: 201 };
});
