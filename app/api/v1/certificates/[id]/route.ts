import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { certificateTemplateOut } from "@/lib/api/v1/admin-schemas";

/** GET /api/v1/certificates/{id} — one certificate template. */
export const GET = apiRoute<{ id: string }>({ scope: "certificates:read" }, async (ctx) => {
  const certificate = await prisma.certificate.findFirst({
    where: { id: ctx.params.id, tenantId: ctx.tenantId },
    include: { _count: { select: { awards: true } } },
  });
  if (!certificate) throw new DomainError(404, "not_found", "Certificate not found.");
  return { data: certificateTemplateOut(certificate) };
});
