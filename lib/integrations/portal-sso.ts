import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { isProd } from "@/lib/env";
import { configOf, openSecrets } from "@/lib/integrations/store";
import { tenantHttpOrigin } from "@/lib/url/tenant";
import type { TenantIntegration } from "@/lib/generated/prisma/client";

/**
 * "Your portal" single sign-on: the academy's own system (school portal, HR,
 * CRM) is where learners log in, and it vouches for them to the academy.
 *
 * One connection per academy (`TenantIntegration.provider = "portal_sso"`).
 * Its signing secret is generated here, never typed by an admin, and is
 * sealed in `secretsEnc` like every other integration credential. The portal
 * uses it to sign a short-lived token (lib/auth/sso-token.ts) and sends the
 * learner's browser to /api/sso/token. The same connection also carries:
 *  - loginUrl: where signed-out learners are sent to sign in (with return_to);
 *  - logoutUrl: where learners land after signing out of the academy;
 *  - accountUrl: the "Manage account" link shown to learners whose account
 *    the portal owns (Client.managedExternally).
 */

export const PORTAL_PROVIDER = "portal_sso";
export const PORTAL_TOKEN_PATH = "/api/sso/token";
export const PORTAL_LOGOUT_PATH = "/api/sso/logout";
/** Notes a hop to the portal's login page; see app/api/sso/portal-login. */
export const PORTAL_HOP_COOKIE = "__mt-portal-hop";

export type PortalSettings = {
  /** Shown to learners: "Continue with {name}", "managed by {name}". */
  name: string;
  loginUrl: string | null;
  logoutUrl: string | null;
  accountUrl: string | null;
  /** Send signed-out learners straight to loginUrl instead of showing a button. */
  autoRedirect: boolean;
  /** Create a learner the first time a token names an unknown one. */
  jit: boolean;
  /** Let the token's `courses` / `groups` claims enrol the learner. */
  allowEnrol: boolean;
  /** Learners signed in this way become read-only (managedExternally). */
  markManaged: boolean;
};

export type PortalConnection = { id: string; tenantId: string; settings: PortalSettings; enabled: boolean };

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function portalSettings(row: Pick<TenantIntegration, "configJson" | "name">): PortalSettings {
  const c = configOf(row);
  return {
    name: str(row.name) ?? "your portal",
    loginUrl: str(c.loginUrl),
    logoutUrl: str(c.logoutUrl),
    accountUrl: str(c.accountUrl),
    autoRedirect: c.autoRedirect === true,
    jit: c.jit === true,
    allowEnrol: c.allowEnrol === true,
    // On unless switched off: the portal owning the account is the point.
    markManaged: c.markManaged !== false,
  };
}

/** 32 random bytes, base64url: the HMAC key the portal signs tokens with. */
export function newSigningSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** The connection row for an academy, or null. Call inside tenant context. */
export async function portalRow(tenantId: string): Promise<TenantIntegration | null> {
  return prisma.tenantIntegration.findFirst({ where: { tenantId, provider: PORTAL_PROVIDER } });
}

/** The academy's portal connection if it exists and is switched on. */
export async function portalConnection(tenantId: string): Promise<PortalConnection | null> {
  const row = await portalRow(tenantId);
  if (!row || row.status === "DISABLED") return null;
  return { id: row.id, tenantId: row.tenantId, settings: portalSettings(row), enabled: true };
}

export function portalSigningSecret(row: Pick<TenantIntegration, "tenantId" | "provider" | "secretsEnc">): string | null {
  try {
    return openSecrets(row).signingSecret || null;
  } catch {
    return null;
  }
}

export function portalTokenUrl(slug: string): string {
  return `${tenantHttpOrigin(slug)}${PORTAL_TOKEN_PATH}`;
}

/**
 * A URL the academy may send a browser to: https, or http on localhost
 * outside production (for portals in development). Returns the normalised
 * URL, or null for anything else.
 */
export function browserUrl(raw: unknown): string | null {
  const s = str(raw);
  if (!s || s.length > 500) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const local = u.hostname === "localhost" || u.hostname.endsWith(".localhost") || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local && !isProd)) return null;
  return u.toString();
}

/** loginUrl with `return_to` (the academy URL to come back to) appended. */
export function portalLoginHref(settings: PortalSettings, returnTo: string): string | null {
  if (!settings.loginUrl) return null;
  const u = new URL(settings.loginUrl);
  u.searchParams.set("return_to", returnTo);
  return u.toString();
}

/**
 * Hosts a front-channel logout may bounce back to: those of the portal's own
 * login and logout URLs, never anywhere else (no open redirect).
 */
export function portalReturnHostAllowed(settings: PortalSettings, target: string): boolean {
  let host: string;
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (browserUrl(u.toString()) === null) return false;
    host = u.host.toLowerCase();
  } catch {
    return false;
  }
  return [settings.loginUrl, settings.logoutUrl, settings.accountUrl].some((s) => {
    if (!s) return false;
    try {
      return new URL(s).host.toLowerCase() === host;
    } catch {
      return false;
    }
  });
}
