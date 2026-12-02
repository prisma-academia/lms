import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

/**
 * Bearer token for one item's HLS playlists.
 *
 * Access is decided where the context is — a learner's library entitlement, a
 * course enrolment, a staff preview — and that decision is then carried by this
 * token. The stream route only has to verify it, so it needs no session, works
 * for native HLS players that fetch playlists on their own, and never repeats
 * the access rules.
 *
 * HMAC-SHA256 over a tiny JSON payload with node:crypto (the PRD bans JWT
 * libraries). The key is derived from SESSION_SECRET with a fixed label, so it
 * rotates with it and cannot be confused with any other HMAC in the app.
 */

export type PlaybackClaims = {
  /** tenantId */
  t: string;
  /** library item id */
  i: string;
  /** expiry, unix seconds */
  e: number;
};

function key(): Buffer {
  return createHmac("sha256", env.SESSION_SECRET).update("media-playback-v1").digest();
}

function sign(payload: string): string {
  return createHmac("sha256", key()).update(payload).digest("base64url");
}

export function signPlaybackToken(
  tenantId: string,
  itemId: string,
  ttlSeconds: number = env.MEDIA_TOKEN_TTL_SECONDS
): string {
  const claims: PlaybackClaims = { t: tenantId, i: itemId, e: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Null for anything malformed, tampered with or expired. */
export function verifyPlaybackToken(token: string): PlaybackClaims | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);

  const expected = Buffer.from(sign(payload));
  const presented = Buffer.from(sig);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<PlaybackClaims>;
    if (typeof claims.t !== "string" || typeof claims.i !== "string" || typeof claims.e !== "number") return null;
    if (claims.e * 1000 < Date.now()) return null;
    return { t: claims.t, i: claims.i, e: claims.e };
  } catch {
    return null;
  }
}
