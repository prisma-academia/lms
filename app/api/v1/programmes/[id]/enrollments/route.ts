import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { ProgrammeEnrollmentCreate, ProgrammeEnrollmentListQuery, programmeEnrollmentOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { enrollInProgramme, findProgramme } from "@/lib/programmes/service";

type P = { id: string };

/** GET /api/v1/programmes/{id}/enrollments — `updated_since` filters on the enrolment time. */
export const GET = apiRoute<P>({ scope: "enrollments:read" }, async (ctx) => {
  const q = ctx.query(ProgrammeEnrollmentListQuery);
  await findProgramme(ctx.tenantId, ctx.params.id);
  const rows = await prisma.programmeEnrollment.findMany({
    where: {
      tenantId: ctx.tenantId,
      programmeId: ctx.params.id,
      ...sinceFilter(q, "enrolledAt"),
      ...(q.learner_id ? { clientId: q.learner_id } : {}),
      ...(q.completed === "true" ? { completedAt: { not: null } } : q.completed === "false" ? { completedAt: null } : {}),
    },
    ...pageArgs(q, "enrolledAt"),
  });
  return page(rows, q, (e) => programmeEnrollmentOut(e));
});

/**
 * POST /api/v1/programmes/{id}/enrollments — enrol a learner on every
 * published course of the programme. 201 when the learner is new to the
 * programme, 200 when they were already in it (newly published courses are
 * still added).
 */
export const POST = apiRoute<P>({ scope: "enrollments:write" }, async (ctx) => {
  const { learnerId } = ctx.json(ProgrammeEnrollmentCreate);
  const r = await enrollInProgramme(apiKeyActor(ctx), ctx.params.id, learnerId);
  return {
    data: programmeEnrollmentOut(r.membership, { enrolledCourses: r.enrolledCourses, newCourseEnrollments: r.newCourseEnrollments }),
    status: r.created ? 201 : 200,
  };
});
