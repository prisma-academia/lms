import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { readSessionToken, revokeSession, COOKIE_NAMES } from "@/lib/auth/session";
import { resolveHost } from "@/lib/auth/context";
import { apexHostname, isProd } from "@/lib/env";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { rawPrisma } from "@/lib/db/raw-client";
import { runWithContext } from "@/lib/db/tenant-context";
import { portalConnection } from "@/lib/integrations/portal-sso";
import { logger } from "@/lib/logger";

/**
 * Where a learner's browser should go after signing out, when the academy's
 * own portal is where they sign in: the portal's logout URL, or (when the
 * sign-in page would bounce them straight back to the portal) the academy's
 * own form. Null: the caller's usual destination.
 */
async function learnerLogoutTarget(slug: string | null): Promise<string | null> {
  if (!slug) return null;
  try {
    const tenant = await rawPrisma.tenant.findUnique({ where: { slug }, select: { id: true } });
    if (!tenant) return null;
    const portal = await runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, () => portalConnection(tenant.id));
    if (!portal) return null;
    if (portal.settings.logoutUrl) return portal.settings.logoutUrl;
    if (portal.settings.loginUrl && portal.settings.autoRedirect) return "/auth/login?builtin=1&local=1";
    return null;
  } catch (err) {
    logger.warn({ err }, "portal_logout_target_failed");
    return null;
  }
}

export async function POST(request: Request) {
  try {
    await requireCsrf(request);
    const h = await headers();
    const ctx = resolveHost(h.get("host"));
    const logoutCtx = h.get("x-logout-context");
    const isAdmin = logoutCtx === "tenant-admin";

    let cookieName: string;
    let redirectTo: string | null = null;
    if (ctx.mode === "platform") {
      const token = await readSessionToken("PLATFORM");
      if (token) await revokeSession(token);
      cookieName = COOKIE_NAMES.platform;
    } else if (isAdmin) {
      const token = await readSessionToken("TENANT");
      if (token) await revokeSession(token);
      cookieName = COOKIE_NAMES.tenant;
    } else {
      const token = await readSessionToken("CLIENT");
      if (token) await revokeSession(token);
      cookieName = COOKIE_NAMES.client;
      redirectTo = ctx.mode === "tenant" ? await learnerLogoutTarget(ctx.slug) : null;
    }

    const res = NextResponse.json({ data: { ok: true, redirectTo }, error: null }, { status: 200 });
    res.cookies.set({
      name: cookieName,
      value: "",
      httpOnly: true,
      sameSite: "lax",
      secure: isProd,
      path: "/",
      expires: new Date(0),
      maxAge: 0,
      ...(ctx.mode === "platform" && isProd ? { domain: apexHostname() } : {}),
    });
    return res;
  } catch (e) {
    return handleError(e);
  }
}
