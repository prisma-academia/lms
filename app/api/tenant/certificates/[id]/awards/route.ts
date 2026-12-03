import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { staffActor } from "@/lib/courses/actor";
import { issueCertificate } from "@/lib/certificates/service";

const IssueBody = z.object({ clientId: z.string().min(1) });

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_CERTIFICATES_READ.key);
    const { id } = await ctx.params;
    const certificate = await prisma.certificate.findFirst({ where: { id, tenantId: actor.tenantId } });
    if (!certificate) throw new DomainError(404, "not_found", "Certificate not found.");
    const awards = await prisma.certificateAward.findMany({
      where: { certificateId: id },
      orderBy: { issuedAt: "desc" },
      include: { client: { select: { email: true, firstName: true, lastName: true } } },
    });
    return ok({ awards });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_CERTIFICATES_WRITE.key);
    const { id } = await ctx.params;
    const { clientId } = IssueBody.parse(await request.json());
    const { award } = await issueCertificate(staffActor(actor, requestMeta(request)), id, clientId);
    return ok({ award }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
