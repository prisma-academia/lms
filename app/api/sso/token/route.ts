import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { rawPrisma } from "@/lib/db/raw-client";
import { resolveHost } from "@/lib/auth/context";
import { createSession, readSessionToken, revokeSession } from "@/lib/auth/session";
import { audit } from "@/lib/auth/audit";
import { safeNextPath } from "@/lib/auth/next-path";
import { enforceRateLimit, RATE_PRESETS } from "@/lib/auth/rate-limit";
import { SSO_TOKEN_SKEW_SEC, verifySsoToken, type SsoTokenFailure } from "@/lib/auth/sso-token";
import { DomainError } from "@/lib/api/errors";
import { clientIpOf } from "@/lib/api/v1/keys";
import { runWithContext } from "@/lib/db/tenant-context";
import { markError } from "@/lib/integrations/store";
import { PORTAL_HOP_COOKIE, portalRow, portalSettings, portalSigningSecret } from "@/lib/integrations/portal-sso";
import { mergeExternalProfile, type ExternalProfileInput } from "@/lib/learners/profile-sync";
import { provisionLearner, resolveCourses, resolveGroups } from "@/lib/learners/provision";
import { tenantHttpOrigin } from "@/lib/url/tenant";
import { ssoLoginPath } from "@/lib/integrations/sso-urls";
import { logger } from "@/lib/logger";
import { env } from "@/lib/env";

/**
 * GET  /api/sso/token?token=…   (or POST, form field `token`)
 *
 * Portal single sign-on. The academy's own portal signs a short-lived token
 * with the academy's signing secret (lib/auth/sso-token.ts) and sends the
 * learner's browser here. We check it, make sure it has not been used,
 * create or refresh the learner by the portal's id (`sub` → externalId),
 * optionally enrol them, start an ordinary learner session and land them on
 * `redirect` (default /dashboard): a learner path, or the full academy URL the
 * portal was handed as `return_to`.
 *
 * Any failure lands on the learner sign-in page with `?sso=<reason>`, never
 * on an error page: the person arriving is a learner, not a developer.
 */

type FailReason = SsoTokenFailure | "unavailable" | "used" | "no_account" | "suspended" | "conflict" | "rate_limited" | "error";

const RECORDED: ReadonlySet<FailReason> = new Set(["bad_header", "bad_signature", "wrong_audience", "expired", "not_yet_valid", "lifetime_too_long", "missing_claim", "conflict"]);

const DESCRIBE: Partial<Record<FailReason, string>> = {
  bad_header: "Portal SSO: a token used an algorithm other than HS256.",
  bad_signature: "Portal SSO: a token's signature did not match the signing secret.",
  wrong_audience: "Portal SSO: a token's aud did not name this academy.",
  expired: "Portal SSO: a token had expired (check the portal server's clock).",
  not_yet_valid: "Portal SSO: a token was issued in the future (check the portal server's clock).",
  lifetime_too_long: "Portal SSO: a token lived longer than 5 minutes (exp − iat).",
  missing_claim: "Portal SSO: a token was missing a required claim (sub, jti, iat or exp).",
  conflict: "Portal SSO: a token's email belongs to a learner linked to a different portal id.",
};

async function tokenFrom(request: Request): Promise<string> {
  if (request.method === "POST") {
    try {
      const form = await request.formData();
      const v = form.get("token");
      return typeof v === "string" ? v : "";
    } catch {
      return "";
    }
  }
  return new URL(request.url).searchParams.get("token") ?? "";
}

function jtiHash(integrationId: string, jti: string): string {
  return createHash("sha256").update(`${integrationId}:${jti}`).digest("hex");
}

/** A profile claim that would not validate is dropped, not allowed to block sign-in. */
function usableProfile(raw: Record<string, unknown> | null): ExternalProfileInput | undefined {
  if (!raw) return undefined;
  const p: ExternalProfileInput = {};
  const s = (v: unknown) => (typeof v === "string" ? v : v === null ? null : undefined);
  const displayName = raw.display_name ?? raw.displayName;
  if (typeof displayName === "string" && displayName.trim()) p.displayName = displayName.trim();
  for (const [key, claim] of [["headline", "headline"], ["bio", "bio"], ["location", "location"], ["dateOfBirth", "date_of_birth"]] as const) {
    const v = s(raw[claim] ?? raw[key]);
    if (v !== undefined) p[key] = v;
  }
  if (raw.links && typeof raw.links === "object" && !Array.isArray(raw.links)) {
    const l = raw.links as Record<string, unknown>;
    p.links = {};
    for (const k of ["website", "linkedin", "github", "x"] as const) {
      const v = s(l[k]);
      if (v !== undefined) p.links[k] = v;
    }
  }
  try {
    mergeExternalProfile({}, p, "Learner");
    return p;
  } catch {
    logger.warn("portal_sso_profile_claim_dropped");
    return undefined;
  }
}

/** The `redirect` claim as a learner path. A full URL counts only on this academy's own origin. */
function landingPath(raw: string | null, origin: string): string | null {
  if (!raw) return null;
  const path = raw.startsWith(`${origin}/`) ? raw.slice(origin.length) : raw;
  return safeNextPath(path);
}

async function handle(request: Request): Promise<Response> {
  const host = resolveHost(request.headers.get("host"));
  if (host.mode !== "tenant") return new NextResponse("Not found", { status: 404 });
  const origin = tenantHttpOrigin(host.slug);
  const toLogin = (reason: FailReason) => NextResponse.redirect(`${origin}${ssoLoginPath("learner", reason)}`, 303);
  const ip = clientIpOf(request.headers);
  const userAgent = request.headers.get("user-agent");

  try {
    await enforceRateLimit(RATE_PRESETS.PORTAL_SSO, [ip]);
  } catch {
    return toLogin("rate_limited");
  }

  try {
    const tenant = await rawPrisma.tenant.findUnique({ where: { slug: host.slug }, select: { id: true, slug: true, status: true } });
    if (!tenant || tenant.status !== "ACTIVE") return toLogin("unavailable");
    const token = await tokenFrom(request);

    return await runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, async () => {
      const row = await portalRow(tenant.id);
      if (!row || row.status === "DISABLED") return toLogin("unavailable");
      const secret = portalSigningSecret(row);
      if (!secret) return toLogin("unavailable");
      const settings = portalSettings(row);

      // aud may be the academy's address with or without the scheme, or its slug.
      const checked = verifySsoToken(token, { secret, audiences: [origin, `${tenant.slug}.${env.APP_DOMAIN}`, tenant.slug] });
      if (!checked.ok) {
        if (RECORDED.has(checked.reason)) await markError(row.id, `${DESCRIBE[checked.reason] ?? checked.reason}${checked.detail ? ` (${checked.detail})` : ""}`);
        return toLogin(checked.reason);
      }
      const claims = checked.claims;

      // Single use: the jti is recorded before anything else happens.
      try {
        await prisma.ssoTokenReplay.create({
          data: {
            tenantId: tenant.id,
            integrationId: row.id,
            jtiHash: jtiHash(row.id, claims.jti),
            expiresAt: new Date((claims.exp + SSO_TOKEN_SKEW_SEC + 60) * 1000),
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code === "P2002") return toLogin("used");
        throw err;
      }

      const by = { actorType: "SYSTEM" as const, actorId: null, ip, userAgent };
      const courseIds = settings.allowEnrol ? await resolveCourses(tenant.id, claims.courses, false) : [];
      const groupIds = settings.allowEnrol ? await resolveGroups(tenant.id, claims.groups, { strict: false, byNameToo: true }) : [];

      let result;
      try {
        result = await provisionLearner(
          tenant.id,
          {
            externalId: claims.sub,
            email: claims.email ?? undefined,
            firstName: claims.firstName ?? undefined,
            lastName: claims.lastName ?? undefined,
            phone: claims.phone ?? undefined,
            profile: usableProfile(claims.profile),
            ...(settings.markManaged ? { managedExternally: true } : {}),
          },
          { create: settings.jit, courseIds, groupIds, by }
        );
      } catch (err) {
        if (err instanceof DomainError) {
          if (err.code === "learner_suspended") return toLogin("suspended");
          if (err.code === "not_found" || err.code === "email_required") return toLogin("no_account");
          if (err.code === "email_taken" || err.code === "external_id_taken") {
            await markError(row.id, DESCRIBE.conflict as string);
            return toLogin("conflict");
          }
          logger.warn({ err, tenantId: tenant.id }, "portal_sso_provision_refused");
          return toLogin("error");
        }
        throw err;
      }
      const client = result.learner;

      // Whoever was signed in on this browser is signed out first.
      const previous = await readSessionToken("CLIENT");
      if (previous) await revokeSession(previous);

      await prisma.client.update({ where: { id: client.id }, data: { lastLoginAt: new Date(), failedLoginAttempts: 0, lockedUntil: null } });
      const forceChange = client.mustChangePassword && !client.managedExternally;
      await createSession({
        userId: client.id,
        userType: "CLIENT",
        tenantId: tenant.id,
        scope: forceChange ? "MUST_CHANGE_PASSWORD" : "FULL",
        ip,
        userAgent,
      });
      await audit({
        actorType: "CLIENT",
        actorId: client.id,
        action: "auth.client_portal_sso",
        tenantId: tenant.id,
        targetType: "Client",
        targetId: client.id,
        after: {
          created: result.created,
          enrolled: result.enrolled.filter((e) => e.created).map((e) => e.courseId),
          groupsAdded: result.groupsAdded,
        } as object,
        ip,
        userAgent,
      });
      const next = forceChange ? "/auth/change-password" : (landingPath(claims.redirect, origin) ?? "/dashboard");
      const res = NextResponse.redirect(`${origin}${next}`, 303);
      // The round trip through the portal is complete: no loop to guard against.
      res.cookies.set({ name: PORTAL_HOP_COOKIE, value: "", path: "/", maxAge: 0 });
      return res;
    });
  } catch (err) {
    logger.error({ err }, "portal_sso_failed");
    return toLogin("error");
  }
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
