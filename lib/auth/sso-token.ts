import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Portal single sign-on tokens: checked by hand, with node:crypto only.
 *
 * The academy's own portal signs a short-lived assertion with the academy's
 * signing secret (HMAC-SHA256) and sends the learner's browser to
 * /api/sso/token. The wire format is the JWS compact serialization
 * ("header.payload.signature", base64url, `alg: HS256`): every language
 * already has a way to make one, so integrators need no SDK from us.
 *
 * This is NOT a session format (PRD §16.4): a verified token is used once,
 * to start an ordinary opaque session, and then forgotten. No JWT library is
 * involved; the checks below are the whole of it, kept strict on purpose:
 *  - the header must say exactly `alg: "HS256"` (never "none", never an
 *    asymmetric alg a confused verifier could be tricked into), and carry no
 *    `crit` extensions we would be bound to understand;
 *  - the signature is compared in constant time;
 *  - `aud` must name this academy, so a token minted for one academy cannot
 *    be replayed at another that happens to share a portal;
 *  - the lifetime is at most five minutes (iat → exp), with one minute of
 *    clock skew either way;
 *  - `jti` is required: the caller records it, so each token works once.
 *
 * Pure: no I/O, no clock unless given one. `npm run verify:sso-token`.
 */

export const SSO_TOKEN_MAX_LIFETIME_SEC = 300;
export const SSO_TOKEN_SKEW_SEC = 60;
/** Longer than any sensible token; bounds the work done on junk. */
export const SSO_TOKEN_MAX_LENGTH = 8192;

export type SsoTokenClaims = {
  /** The portal's id for the learner: Client.externalId. */
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  profile: Record<string, unknown> | null;
  redirect: string | null;
  courses: string[];
  groups: string[];
};

export type SsoTokenFailure =
  | "malformed"
  | "bad_header"
  | "bad_signature"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "lifetime_too_long"
  | "missing_claim";

export type SsoTokenResult = { ok: true; claims: SsoTokenClaims } | { ok: false; reason: SsoTokenFailure; detail?: string };

function b64urlDecode(part: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) return null;
  return Buffer.from(part, "base64url");
}

function parseJsonObject(part: string): Record<string, unknown> | null {
  const buf = b64urlDecode(part);
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function text(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= max ? t : null;
}

function refs(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  return list
    .filter((x): x is string | number => typeof x === "string" || typeof x === "number")
    .map((x) => String(x).trim())
    .filter((x) => x.length > 0 && x.length <= 200)
    .slice(0, 50);
}

function numericDate(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null;
}

/** HMAC-SHA256 over "header.payload", base64url — what the portal computes. */
export function signSsoSigningInput(signingInput: string, secret: string): string {
  return createHmac("sha256", secret).update(signingInput).digest("base64url");
}

/**
 * Make a token. For tests, the verify script and the docs' samples; the
 * academy itself never needs to sign one.
 */
export function signSsoToken(payload: Record<string, unknown>, secret: string, header: Record<string, unknown> = { alg: "HS256", typ: "JWT" }): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.${signSsoSigningInput(`${h}.${p}`, secret)}`;
}

export function verifySsoToken(
  token: string,
  opts: { secret: string; audiences: string[]; nowSec?: number }
): SsoTokenResult {
  if (typeof token !== "string" || token.length === 0 || token.length > SSO_TOKEN_MAX_LENGTH) return { ok: false, reason: "malformed" };
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return { ok: false, reason: "malformed" };
  const [h, p, s] = parts;

  const header = parseJsonObject(h);
  if (!header) return { ok: false, reason: "malformed" };
  if (header.alg !== "HS256") return { ok: false, reason: "bad_header", detail: "alg must be HS256" };
  if (header.crit !== undefined) return { ok: false, reason: "bad_header", detail: "crit is not supported" };
  if (header.typ !== undefined && (typeof header.typ !== "string" || !/^(application\/)?jwt$/i.test(header.typ))) {
    return { ok: false, reason: "bad_header", detail: "typ must be JWT" };
  }

  // Signature before anything in the payload is believed.
  const given = b64urlDecode(s);
  const expected = Buffer.from(signSsoSigningInput(`${h}.${p}`, opts.secret), "base64url");
  if (!given || given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };

  const c = parseJsonObject(p);
  if (!c) return { ok: false, reason: "malformed" };

  const auds = Array.isArray(c.aud) ? c.aud : [c.aud];
  const accepted = new Set(opts.audiences.map((a) => a.replace(/\/+$/, "").toLowerCase()));
  const audOk = auds.some((a) => typeof a === "string" && accepted.has(a.replace(/\/+$/, "").toLowerCase()));
  if (!audOk) return { ok: false, reason: "wrong_audience" };

  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const iat = numericDate(c.iat);
  const exp = numericDate(c.exp);
  if (iat === null) return { ok: false, reason: "missing_claim", detail: "iat" };
  if (exp === null) return { ok: false, reason: "missing_claim", detail: "exp" };
  if (exp - iat > SSO_TOKEN_MAX_LIFETIME_SEC) return { ok: false, reason: "lifetime_too_long" };
  if (iat > now + SSO_TOKEN_SKEW_SEC) return { ok: false, reason: "not_yet_valid" };
  if (exp <= now - SSO_TOKEN_SKEW_SEC) return { ok: false, reason: "expired" };
  const nbf = numericDate(c.nbf);
  if (nbf !== null && nbf > now + SSO_TOKEN_SKEW_SEC) return { ok: false, reason: "not_yet_valid" };

  const sub = text(typeof c.sub === "number" ? String(c.sub) : c.sub, 200);
  if (!sub) return { ok: false, reason: "missing_claim", detail: "sub" };
  const jti = text(c.jti, 200);
  if (!jti) return { ok: false, reason: "missing_claim", detail: "jti" };

  const email = text(c.email, 320);
  const profile = c.profile && typeof c.profile === "object" && !Array.isArray(c.profile) ? (c.profile as Record<string, unknown>) : null;
  return {
    ok: true,
    claims: {
      sub,
      jti,
      iat,
      exp,
      email: email ? email.toLowerCase() : null,
      firstName: text(c.first_name ?? c.given_name, 100),
      lastName: text(c.last_name ?? c.family_name, 100),
      phone: text(c.phone ?? c.phone_number, 40),
      profile,
      redirect: text(c.redirect, 500),
      courses: refs(c.courses),
      groups: refs(c.groups),
    },
  };
}
