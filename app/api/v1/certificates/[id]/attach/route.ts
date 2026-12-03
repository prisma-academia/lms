import { apiRoute } from "@/lib/api/v1/route";
import { CertificateAttach, certificateTemplateOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { attachCertificateTemplate } from "@/lib/certificates/service";

/** POST /api/v1/certificates/{id}/attach — award this template on completing a course (or programme). */
export const POST = apiRoute<{ id: string }>({ scope: "certificates:write" }, async (ctx) => {
  const body = ctx.json(CertificateAttach);
  const certificate = await attachCertificateTemplate(apiKeyActor(ctx), ctx.params.id, body);
  return { data: certificateTemplateOut(certificate) };
});
