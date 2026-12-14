import { redirect } from "next/navigation";
import { ClientLoginForm } from "./form";
import { AuthCard } from "@/components/auth-card";
import { SsoButtons } from "@/components/sso-buttons";
import { SESSION_ENDED, safeNextPath } from "@/lib/auth/next-path";
import { requireExistingTenant } from "@/lib/auth/tenant-page";
import { renderDesignedPage } from "@/lib/site/render-page";
import { runWithContext } from "@/lib/db/tenant-context";
import { portalConnection, type PortalSettings } from "@/lib/integrations/portal-sso";
import { buttonVariants } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { logger } from "@/lib/logger";

type Props = {
  searchParams: Promise<{
    next?: string | string[];
    builtin?: string | string[];
    session?: string | string[];
    local?: string | string[];
    sso?: string | string[];
    /** A one-time sign-in link that failed (/api/auth/login-link). */
    link?: string | string[];
  }>;
};

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function portalHop(next: string | null, manual: boolean): string {
  const q = new URLSearchParams();
  if (next) q.set("next", next);
  if (manual) q.set("manual", "1");
  const s = q.toString();
  return `/api/sso/portal-login${s ? `?${s}` : ""}`;
}

export default async function ClientLoginPage({ searchParams }: Props) {
  const params = await searchParams;
  const raw = params.next;
  // Checked here as well as by the API: the form only ever carries a
  // destination that has already been reduced to a path on this site.
  const next = safeNextPath(Array.isArray(raw) ? raw[0] : raw);
  const sessionEnded = (Array.isArray(params.session) ? params.session[0] : params.session) === SESSION_ENDED;
  const local = first(params.local) === "1";

  // The academy's own portal, when it is where learners sign in. With
  // auto-redirect on, a signed-out learner goes straight there (unless they
  // asked for this form with ?local=1, or have just come back with an SSO or
  // sign-in-link error to read). The hop route guards against a redirect loop.
  const tenant = await requireExistingTenant();
  let portal: PortalSettings | null = null;
  try {
    portal = (await runWithContext({ mode: "tenant-admin", tenantId: tenant.tenant!.id }, () => portalConnection(tenant.tenant!.id)))?.settings ?? null;
  } catch (err) {
    logger.warn({ err }, "portal_lookup_failed");
  }
  if (portal?.loginUrl && portal.autoRedirect && !local && !first(params.sso) && !first(params.link)) redirect(portalHop(next, false));

  // The academy's own sign-in page, if it has published one that works.
  // `?builtin=1` always shows the standard screen: the way back in if a
  // designed page ever goes wrong.
  if ((Array.isArray(params.builtin) ? params.builtin[0] : params.builtin) !== "1") {
    const designed = await renderDesignedPage({ tenantId: tenant.tenant!.id, kind: "LOGIN", next });
    if (designed) return designed.element;
  }

  return (
    <AuthCard
      title="Sign in"
      subtitle={
        sessionEnded
          ? next
            ? "You were signed out. Sign in again and we'll take you straight back to where you were."
            : "You were signed out. Sign in again to carry on learning."
          : next
            ? "Sign in and we'll take you straight back to where you were."
            : "Welcome back. Enter your email and password to carry on learning."
      }
    >
      {portal?.loginUrl ? (
        <div className="mb-5 space-y-3">
          <a href={portalHop(next, true)} className={buttonVariants({ className: "w-full" })}>
            <Icon name="user-check" />
            Continue with {portal.name}
          </a>
          <div className="flex items-center gap-3 text-xs font-bold uppercase tracking-wide text-muted-foreground" aria-hidden>
            <span className="h-0.5 flex-1 bg-border" />
            or use your email
            <span className="h-0.5 flex-1 bg-border" />
          </div>
        </div>
      ) : null}
      <ClientLoginForm next={next} />
      <SsoButtons audience="learner" next={next} />
    </AuthCard>
  );
}
