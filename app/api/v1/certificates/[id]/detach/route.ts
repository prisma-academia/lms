import { apiRoute } from "@/lib/api/v1/route";
import { certificateTemplateOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { detachCertificateTemplate } from "@/lib/certificates/service";

/** POST /api/v1/certificates/{id}/detach — stop awarding it automatically; issued certificates stay valid. */
export const POST = apiRoute<{ id: string }>({ scope: "certificates:write" }, async (ctx) => {
  const certificate = await detachCertificateTemplate(apiKeyActor(ctx), ctx.params.id);
  return { data: certificateTemplateOut(certificate) };
});
