import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { CertificateTemplateCreate, CertificateTemplateListQuery, certificateTemplateOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { createCertificateTemplate } from "@/lib/certificates/service";

/** GET /api/v1/certificates — certificate templates. */
export const GET = apiRoute({ scope: "certificates:read" }, async (ctx) => {
  const q = ctx.query(CertificateTemplateListQuery);
  const rows = await prisma.certificate.findMany({
    where: {
      tenantId: ctx.tenantId,
      ...sinceFilter(q, "updatedAt"),
      ...(q.course_id ? { courseId: q.course_id } : {}),
      ...(q.programme_id ? { programmeId: q.programme_id } : {}),
    },
    include: { _count: { select: { awards: true } } },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, certificateTemplateOut);
});

/** POST /api/v1/certificates — a template with the default design; staff can restyle it in the editor. */
export const POST = apiRoute({ scope: "certificates:write" }, async (ctx) => {
  const body = ctx.json(CertificateTemplateCreate);
  const certificate = await createCertificateTemplate(apiKeyActor(ctx), body);
  return { data: certificateTemplateOut({ ...certificate, _count: { awards: 0 } }), status: 201 };
});
