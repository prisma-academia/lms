import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { rawPrisma } from "@/lib/db/raw-client";
import { resolveHost } from "@/lib/auth/context";
import { safeNextPath } from "@/lib/auth/next-path";
import { runWithContext } from "@/lib/db/tenant-context";
import { isProd } from "@/lib/env";
import { PORTAL_HOP_COOKIE as HOP_COOKIE, portalConnection, portalLoginHref } from "@/lib/integrations/portal-sso";
import { tenantHttpOrigin } from "@/lib/url/tenant";
import { logger } from "@/lib/logger";

/**
 * GET /api/sso/portal-login?next=/path[&manual=1]
 *
 * Sends a signed-out learner to the academy portal's login URL, with
 * `return_to` = the academy page they were heading for. The learner signs in
 * there and the portal sends them back through /api/sso/token.
 *
 * A short-lived cookie notes the hop. If the browser is back here within a
 * few seconds without having signed in, the portal did not complete the
 * round trip; rather than bounce forever, the learner gets the academy's own
 * sign-in form with a note. `manual=1` (the "Continue with …" button) skips
 * that check: a person clicked it on purpose.
 */

const HOP_SECONDS = 20;

export async function GET(request: Request) {
  const host = resolveHost(request.headers.get("host"));
  if (host.mode !== "tenant") return new NextResponse("Not found", { status: 404 });
  const origin = tenantHttpOrigin(host.slug);
  const url = new URL(request.url);
  const next = safeNextPath(url.searchParams.get("next"));
  const local = (reason?: string) => {
    const q = new URLSearchParams({ builtin: "1", local: "1" });
    if (next) q.set("next", next);
    if (reason) q.set("sso", reason);
    return NextResponse.redirect(`${origin}/auth/login?${q.toString()}`, 303);
  };

  try {
    const tenant = await rawPrisma.tenant.findUnique({ where: { slug: host.slug }, select: { id: true, status: true } });
    if (!tenant || tenant.status !== "ACTIVE") return local("unavailable");
    const portal = await runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, () => portalConnection(tenant.id));
    if (!portal?.settings.loginUrl) return local();

    const jar = await cookies();
    if (url.searchParams.get("manual") !== "1" && jar.get(HOP_COOKIE)) return local("portal_loop");

    const target = portalLoginHref(portal.settings, `${origin}${next ?? "/dashboard"}`);
    if (!target) return local();
    const res = NextResponse.redirect(target, 303);
    res.cookies.set({ name: HOP_COOKIE, value: "1", httpOnly: true, sameSite: "lax", secure: isProd, path: "/", maxAge: HOP_SECONDS });
    return res;
  } catch (err) {
    logger.warn({ err }, "portal_login_redirect_failed");
    return local();
  }
}
