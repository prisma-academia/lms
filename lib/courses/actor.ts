import type { ActorType } from "@/lib/generated/prisma/enums";

/**
 * Who is making a change, independent of how they reached us (admin session,
 * Developer API key, MCP). Service functions in lib/courses, lib/assessments
 * and lib/library take one of these instead of a request.
 */
export type ServiceActor = {
  tenantId: string;
  actorType: Extract<ActorType, "TENANT_USER" | "API_KEY">;
  /** TenantUser id or ApiKey id, for the activity log. */
  actorId: string;
  /** The staff member, when there is one (never for API keys). */
  userId: string | null;
  ip: string | null;
  userAgent: string | null;
};

export function staffActor(
  actor: { tenantId: string; userId: string },
  meta: { ip: string | null; userAgent: string | null }
): ServiceActor {
  return { tenantId: actor.tenantId, actorType: "TENANT_USER", actorId: actor.userId, userId: actor.userId, ...meta };
}

export function apiKeyActor(ctx: {
  tenantId: string;
  key: { keyId: string };
  ip: string | null;
  userAgent: string | null;
}): ServiceActor {
  return { tenantId: ctx.tenantId, actorType: "API_KEY", actorId: ctx.key.keyId, userId: null, ip: ctx.ip, userAgent: ctx.userAgent };
}

export function auditFields(actor: ServiceActor) {
  return {
    actorType: actor.actorType,
    actorId: actor.actorId,
    tenantId: actor.tenantId,
    ip: actor.ip,
    userAgent: actor.userAgent,
  } as const;
}
