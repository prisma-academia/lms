import { NextResponse } from "next/server";
import { rawPrisma } from "@/lib/db/raw-client";
import { resolveHost } from "@/lib/auth/context";
import { COOKIE_NAMES, readSessionToken, revokeSession } from "@/lib/auth/session";
import { runWithContext } from "@/lib/db/tenant-context";
import { isProd } from "@/lib/env";
import { portalConnection, portalReturnHostAllowed } from "@/lib/integrations/portal-sso";
import { tenantHttpOrigin } from "@/lib/url/tenant";
import { logger } from "@/lib/logger";

/**
 * GET /api/sso/logout?return_to=https://portal.example.edu/after-logout
 *
 * Front-channel logout for the academy's portal: when a learner logs out of
 * the portal, it can send their browser here (or load it in a hidden frame)
 * to end the academy session too, then come back. `return_to` is honoured
 * only on the host of one of the portal's own configured URLs, so this is
 * never an open redirect; otherwise the learner lands on the sign-in form.
 *
 * Server-to-server alternative: POST /api/v1/learners/{id}/sign-out.
 */
export async function GET(request: Request) {
  const host = resolveHost(request.headers.get("host"));
  if (host.mode !== "tenant") return new NextResponse("Not found", { status: 404 });
  const origin = tenantHttpOrigin(host.slug);
  let target = `${origin}/auth/login?builtin=1&local=1`;

  try {
    const token = await readSessionToken("CLIENT");
    if (token) await revokeSession(token);

    const returnTo = new URL(request.url).searchParams.get("return_to");
    if (returnTo) {
      const tenant = await rawPrisma.tenant.findUnique({ where: { slug: host.slug }, select: { id: true } });
      const portal = tenant ? await runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, () => portalConnection(tenant.id)) : null;
      if (portal && portalReturnHostAllowed(portal.settings, returnTo)) target = returnTo;
    }
  } catch (err) {
    logger.warn({ err }, "portal_front_channel_logout_failed");
  }

  const res = NextResponse.redirect(target, 303);
  res.cookies.set({ name: COOKIE_NAMES.client, value: "", httpOnly: true, sameSite: "lax", secure: isProd, path: "/", expires: new Date(0), maxAge: 0 });
  return res;
}
