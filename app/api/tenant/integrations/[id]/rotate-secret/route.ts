import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { audit, requestMeta } from "@/lib/auth/audit";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { sealSecrets, toView } from "@/lib/integrations/store";
import { requireEncryption } from "@/lib/integrations/manage";
import { PORTAL_PROVIDER, newSigningSecret } from "@/lib/integrations/portal-sso";

/**
 * POST — replace the portal connection's signing secret. The new one is
 * returned this once; tokens signed with the old one stop working at once,
 * so update the portal straight after.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_INTEGRATIONS_WRITE.key);
    requireEncryption();
    const { id } = await ctx.params;
    const row = await prisma.tenantIntegration.findFirst({ where: { id, tenantId: actor.tenantId } });
    if (!row) throw new DomainError(404, "not_found", "Integration not found.");
    if (row.provider !== PORTAL_PROVIDER) throw new DomainError(400, "not_rotatable", "Only the portal connection has a generated secret.");

    const signingSecret = newSigningSecret();
    const fresh = await prisma.tenantIntegration.update({
      where: { id: row.id },
      data: { secretsEnc: sealSecrets(actor.tenantId, row.provider, { signingSecret }), lastError: null, lastErrorAt: null },
    });
    const meta = requestMeta(request);
    await audit({
      actorType: "TENANT_USER",
      actorId: actor.userId,
      action: "integration.secret_rotated",
      tenantId: actor.tenantId,
      targetType: "TenantIntegration",
      targetId: row.id,
      after: { provider: row.provider } as object,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return ok({ integration: toView(fresh), signingSecret });
  } catch (e) {
    return handleError(e);
  }
}
