/**
 * npm run verify:sso-token — the portal SSO token checks (lib/auth/sso-token.ts).
 * Pure: no database, no network. Every way a token can be wrong must fail
 * with the right reason, and a good one must pass with its claims read.
 */
import { createHmac } from "node:crypto";
import {
  SSO_TOKEN_MAX_LIFETIME_SEC,
  signSsoToken,
  verifySsoToken,
  type SsoTokenResult,
} from "../lib/auth/sso-token";
import { browserUrl, portalLoginHref, portalReturnHostAllowed, portalSettings } from "../lib/integrations/portal-sso";
import { ssoTokenSample } from "../app/admin/(dashboard)/developers/docs-samples";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}`, extra ?? "");
  }
}
const reasonOf = (r: SsoTokenResult) => (r.ok ? "ok" : r.reason);

const SECRET = "s3cret-signing-key-for-tests-only-0123456789";
const ORIGIN = "https://westfield.prismalms.com";
const audiences = [ORIGIN, "westfield.prismalms.com", "westfield"];
const NOW = 1_800_000_000;
const base = { aud: ORIGIN, sub: "STU-1001", email: "Ada@Example.edu", jti: "j-1", iat: NOW, exp: NOW + 120 };
const verify = (token: string, nowSec = NOW, secret = SECRET) => verifySsoToken(token, { secret, audiences, nowSec });

console.log("valid tokens");
{
  const r = verify(signSsoToken({ ...base, first_name: "Ada", last_name: "Okafor", courses: ["intro-to-sql", "c2"], groups: "Year 10, Science", redirect: "/courses/intro-to-sql", profile: { headline: "Analyst" } }, SECRET));
  check("a well-formed token passes", r.ok, r);
  if (r.ok) {
    check("sub is read", r.claims.sub === "STU-1001");
    check("email is lower-cased", r.claims.email === "ada@example.edu");
    check("names are read", r.claims.firstName === "Ada" && r.claims.lastName === "Okafor");
    check("courses array is read", r.claims.courses.join("|") === "intro-to-sql|c2");
    check("groups accept a comma list", r.claims.groups.join("|") === "Year 10|Science");
    check("redirect is passed through for the route to vet", r.claims.redirect === "/courses/intro-to-sql");
    check("profile object is passed through", r.claims.profile?.headline === "Analyst");
  }
  check("aud as the bare host passes", verify(signSsoToken({ ...base, aud: "westfield.prismalms.com" }, SECRET)).ok);
  check("aud as the slug passes", verify(signSsoToken({ ...base, aud: "westfield" }, SECRET)).ok);
  check("aud with a trailing slash passes", verify(signSsoToken({ ...base, aud: `${ORIGIN}/` }, SECRET)).ok);
  check("aud as an array containing us passes", verify(signSsoToken({ ...base, aud: ["https://other.example", ORIGIN] }, SECRET)).ok);
  check("numeric sub is accepted", (() => { const r = verify(signSsoToken({ ...base, sub: 42 }, SECRET)); return r.ok && r.claims.sub === "42"; })());
  check("typ omitted is fine", verify(signSsoToken(base, SECRET, { alg: "HS256" })).ok);
  check("clock skew: iat 50s in the future passes", verify(signSsoToken({ ...base, iat: NOW + 50, exp: NOW + 170 }, SECRET)).ok);
  check("clock skew: exp 50s in the past passes", verify(signSsoToken({ ...base, iat: NOW - 170, exp: NOW - 50 }, SECRET)).ok);
  check("exactly the maximum lifetime passes", verify(signSsoToken({ ...base, exp: NOW + SSO_TOKEN_MAX_LIFETIME_SEC }, SECRET)).ok);
}

console.log("header attacks");
{
  const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(base)).toString("base64url");
  check("alg none (empty signature) is malformed", reasonOf(verify(`${noneHeader}.${payload}.`)) === "malformed");
  check("alg none with a signature is refused", reasonOf(verify(`${noneHeader}.${payload}.abc`)) === "bad_header");
  check("alg RS256 is refused", reasonOf(verify(signSsoToken(base, SECRET, { alg: "RS256", typ: "JWT" }))) === "bad_header");
  check("alg hs256 (wrong case) is refused", reasonOf(verify(signSsoToken(base, SECRET, { alg: "hs256" }))) === "bad_header");
  check("crit header is refused", reasonOf(verify(signSsoToken(base, SECRET, { alg: "HS256", crit: ["exp"] }))) === "bad_header");
  check("odd typ is refused", reasonOf(verify(signSsoToken(base, SECRET, { alg: "HS256", typ: "at+jwt" }))) === "bad_header");
}

console.log("signature");
{
  const good = signSsoToken(base, SECRET);
  check("wrong secret is refused", reasonOf(verify(good, NOW, "another-secret")) === "bad_signature");
  const [h, , s] = good.split(".");
  const tampered = Buffer.from(JSON.stringify({ ...base, sub: "STU-9999" })).toString("base64url");
  check("payload edited after signing is refused", reasonOf(verify(`${h}.${tampered}.${s}`)) === "bad_signature");
  check("truncated signature is refused", reasonOf(verify(good.slice(0, -4))) === "bad_signature");
  check("signature with bad characters is refused", reasonOf(verify(`${good.slice(0, -2)}+/`)) === "bad_signature");
  // The signing input is exactly "header.payload", as any JWT library makes it.
  const manual = createHmac("sha256", SECRET).update(`${good.split(".")[0]}.${good.split(".")[1]}`).digest("base64url");
  check("signature matches a plain HMAC-SHA256 of header.payload", manual === s);
}

console.log("claims");
{
  check("wrong audience is refused", reasonOf(verify(signSsoToken({ ...base, aud: "https://other.prismalms.com" }, SECRET))) === "wrong_audience");
  check("missing audience is refused", reasonOf(verify(signSsoToken({ ...base, aud: undefined }, SECRET))) === "wrong_audience");
  check("expired token is refused", reasonOf(verify(signSsoToken({ ...base, iat: NOW - 400, exp: NOW - 100 }, SECRET))) === "expired");
  check("token from the future is refused", reasonOf(verify(signSsoToken({ ...base, iat: NOW + 200, exp: NOW + 300 }, SECRET))) === "not_yet_valid");
  check("nbf in the future is refused", reasonOf(verify(signSsoToken({ ...base, nbf: NOW + 200 }, SECRET))) === "not_yet_valid");
  check("lifetime over 5 minutes is refused", reasonOf(verify(signSsoToken({ ...base, exp: NOW + SSO_TOKEN_MAX_LIFETIME_SEC + 1 }, SECRET))) === "lifetime_too_long");
  check("missing iat is refused", reasonOf(verify(signSsoToken({ ...base, iat: undefined }, SECRET))) === "missing_claim");
  check("missing exp is refused", reasonOf(verify(signSsoToken({ ...base, exp: undefined }, SECRET))) === "missing_claim");
  check("string exp is refused", reasonOf(verify(signSsoToken({ ...base, exp: String(NOW + 60) }, SECRET))) === "missing_claim");
  check("missing jti is refused", reasonOf(verify(signSsoToken({ ...base, jti: undefined }, SECRET))) === "missing_claim");
  check("missing sub is refused", reasonOf(verify(signSsoToken({ ...base, sub: undefined }, SECRET))) === "missing_claim");
  check("blank sub is refused", reasonOf(verify(signSsoToken({ ...base, sub: "   " }, SECRET))) === "missing_claim");
  const r = verify(signSsoToken({ ...base, email: undefined }, SECRET));
  check("missing email still verifies (needed only to create)", r.ok && r.claims.email === null);
  const many = verify(signSsoToken({ ...base, courses: Array.from({ length: 80 }, (_, i) => `c${i}`) }, SECRET));
  check("course list is capped at 50", many.ok && many.claims.courses.length === 50);
}

console.log("malformed input");
{
  check("empty string", reasonOf(verify("")) === "malformed");
  check("two parts", reasonOf(verify("a.b")) === "malformed");
  check("four parts", reasonOf(verify("a.b.c.d")) === "malformed");
  check("non-JSON header", reasonOf(verify(`${Buffer.from("nope").toString("base64url")}.e30.sig`)) === "malformed");
  check("over-long token", reasonOf(verify("a".repeat(9000))) === "malformed");
  const arr = Buffer.from("[]").toString("base64url");
  const hdr = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const sig = createHmac("sha256", SECRET).update(`${hdr}.${arr}`).digest("base64url");
  check("payload that is a JSON array", reasonOf(verify(`${hdr}.${arr}.${sig}`)) === "malformed");
}

console.log("portal settings and URLs");
{
  check("https URL is accepted", browserUrl("https://portal.example.edu/login") === "https://portal.example.edu/login");
  check("javascript: URL is refused", browserUrl("javascript:alert(1)") === null);
  check("URL with credentials is refused", browserUrl("https://u:p@portal.example.edu/") === null);
  check("plain http (non-local) is refused", browserUrl("http://portal.example.edu/") === null);
  const s = portalSettings({ name: "Westfield Portal", configJson: { loginUrl: "https://portal.example.edu/sso?x=1", logoutUrl: "https://portal.example.edu/bye", markManaged: undefined } });
  check("markManaged defaults on", s.markManaged === true);
  check("jit and allowEnrol default off", s.jit === false && s.allowEnrol === false);
  const href = portalLoginHref(s, `${ORIGIN}/courses/x`);
  check("login href keeps its own query and adds return_to", href === `https://portal.example.edu/sso?x=1&return_to=${encodeURIComponent(`${ORIGIN}/courses/x`)}`, href);
  check("return_to on the portal's host is allowed", portalReturnHostAllowed(s, "https://portal.example.edu/after"));
  check("return_to elsewhere is refused", !portalReturnHostAllowed(s, "https://evil.example/after"));
  check("return_to on a lookalike host is refused", !portalReturnHostAllowed(s, "https://portal.example.edu.evil.example/"));
  check("javascript: return_to is refused", !portalReturnHostAllowed(s, "javascript:alert(1)"));
}

async function sampleCheck() {
  console.log("the Node.js sample in the Developer docs");
  // Written out and imported exactly as an integrator would paste it.
  const dir = mkdtempSync(join(tmpdir(), "sso-sample-"));
  try {
    const file = join(dir, "sample.mjs");
    writeFileSync(file, ssoTokenSample("node", ORIGIN));
    const mod = (await import(pathToFileURL(file).href)) as { prismaSsoUrl: (l: object, s: string, r?: string) => string };
    const url = new URL(mod.prismaSsoUrl({ id: 77, email: "ada@example.edu", firstName: "Ada", lastName: "Okafor" }, SECRET, `${ORIGIN}/courses/x`));
    check("the sample's URL points at the token endpoint", url.origin === ORIGIN && url.pathname === "/api/sso/token");
    const r = verifySsoToken(url.searchParams.get("token") ?? "", { secret: SECRET, audiences });
    check("the sample's token verifies", r.ok, r);
    if (r.ok) check("…with its claims", r.claims.sub === "77" && r.claims.firstName === "Ada" && r.claims.redirect === `${ORIGIN}/courses/x`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const lang of ["php", "python"] as const) {
    const code = ssoTokenSample(lang, ORIGIN);
    check(`the ${lang} sample names this academy and the token endpoint`, code.includes(`"aud"`) && code.includes(ORIGIN) && code.includes(`${ORIGIN}/api/sso/token?token=`) && !code.includes("${"));
  }
}

// No top-level await: tsx runs this file as CommonJS.
sampleCheck()
  .catch((err) => {
    failures++;
    console.error(err);
  })
  .then(() => {
    console.log(failures === 0 ? "\nverify:sso-token — all checks passed" : `\nverify:sso-token — ${failures} check(s) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  });
