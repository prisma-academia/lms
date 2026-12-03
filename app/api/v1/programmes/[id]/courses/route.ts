import { apiRoute } from "@/lib/api/v1/route";
import * as out from "@/lib/api/v1/serialize";
import { apiKeyActor } from "@/lib/courses/actor";
import {
  addProgrammeCourse,
  findProgramme,
  programmeCourses,
  ProgrammeCourseAddInput,
  ProgrammeCoursesInput,
  setProgrammeCourses,
} from "@/lib/programmes/service";

type P = { id: string };

/** PUT /api/v1/programmes/{id}/courses — replace the whole list. */
export const PUT = apiRoute<P>({ scope: "programmes:write" }, async (ctx) => {
  const body = ctx.json(ProgrammeCoursesInput);
  await setProgrammeCourses(apiKeyActor(ctx), ctx.params.id, body);
  const programme = await findProgramme(ctx.tenantId, ctx.params.id);
  return { data: out.programme(programme, await programmeCourses(ctx.tenantId, programme.id)) };
});

/** POST /api/v1/programmes/{id}/courses — add one course (or update its settings if it is already there). */
export const POST = apiRoute<P>({ scope: "programmes:write" }, async (ctx) => {
  const body = ctx.json(ProgrammeCourseAddInput);
  await addProgrammeCourse(apiKeyActor(ctx), ctx.params.id, body);
  const programme = await findProgramme(ctx.tenantId, ctx.params.id);
  return { data: out.programme(programme, await programmeCourses(ctx.tenantId, programme.id)) };
});
