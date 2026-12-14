/**
 * npm run verify:portal-sso -- [--server http://127.0.0.1:3012]
 *
 * Portal single sign-on end to end, in a throwaway academy that is created
 * here and deleted in `finally`.
 *
 *  Always (route handlers called directly, real database):
 *   - POST /v1/sso/launch: scope checks for courseIds/groupIds, bad course
 *     ids fail before anything is written, create → 201 + URL + enrolment +
 *     group, a second call refreshes (created false), the learner is managed;
 *   - POST /v1/learners/{id}/sign-out ends every live session;
 *   - learner PATCH carries managedExternally and profile (and refuses an
 *     http:// profile link).
 *
 *  With --server (a running `next dev` on that database; APP_DOMAIN must
 *  match the server's, e.g. localhost:3012):
 *   - /api/sso/token: JIT create + enrol + group + session cookie; replay →
 *     used; wrong secret → bad_signature (recorded on the connection); wrong
 *     audience; JIT off → no_account; allowEnrol off → no enrolment;
 *     suspended → suspended; email adoption; claims refresh the learner;
 *     redirect claim honoured only for learner paths;
 *   - sign-in page: "Continue with …" button; auto-redirect → hop route →
 *     portal with return_to; loop guard; ?local=1 shows the form;
 *   - logout: POST /api/auth/logout returns the portal's logout URL;
 *     /api/sso/logout ends the session and returns only to the portal's host.
 */
import { config } from "dotenv";
import { Browser, nowSec, serverFromArgs, tag as newTag } from "./portal-test-kit";

config();

let failed = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 600));
  }
}

async function main() {
  const { rawPrisma } = await import("../lib/db/raw-client");
  const { newApiKey } = await import("../lib/api/v1/keys");
  const { ALL_API_SCOPES } = await import("../lib/api/v1/scopes");
  const { sealSecrets } = await import("../lib/integrations/store");
  const { newSigningSecret } = await import("../lib/integrations/portal-sso");
  const { signSsoToken } = await import("../lib/auth/sso-token");
  const { tenantHttpOrigin } = await import("../lib/url/tenant");
  const { env } = await import("../lib/env");
  const launch = await import("../app/api/v1/sso/launch/route");
  const signOut = await import("../app/api/v1/learners/[id]/sign-out/route");
  const learnerRoute = await import("../app/api/v1/learners/[id]/route");

  const t = newTag();
  const slug = `zz-sso-${t}`;
  const host = `${slug}.${env.APP_DOMAIN}`;
  const origin = tenantHttpOrigin(slug);
  const tenant = await rawPrisma.tenant.create({ data: { slug, name: "Portal SSO verify (temporary)" } });
  const secret = newSigningSecret();
  const portalConfig = {
    loginUrl: "https://portal.example.test/login",
    logoutUrl: "https://portal.example.test/bye",
    accountUrl: "https://portal.example.test/account",
    autoRedirect: false,
    jit: true,
    allowEnrol: true,
    markManaged: true,
  };

  try {
    const integration = await rawPrisma.tenantIntegration.create({
      data: { tenantId: tenant.id, provider: "portal_sso", name: "Test Portal", configJson: portalConfig, secretsEnc: sealSecrets(tenant.id, "portal_sso", { signingSecret: secret }) },
    });
    const course = await rawPrisma.course.create({ data: { tenantId: tenant.id, title: "Intro to SQL", slug: `intro-sql-${t}`, status: "PUBLISHED", publishedAt: new Date() } });
    const course2 = await rawPrisma.course.create({ data: { tenantId: tenant.id, title: "Statistics", slug: `stats-${t}`, status: "PUBLISHED", publishedAt: new Date() } });
    const draft = await rawPrisma.course.create({ data: { tenantId: tenant.id, title: "Draft", slug: `draft-${t}`, status: "DRAFT" } });
    const group = await rawPrisma.clientGroup.create({ data: { tenantId: tenant.id, name: "Year 10", externalId: `Y10-${t}` } });

    const full = newApiKey();
    await rawPrisma.apiKey.create({ data: { tenantId: tenant.id, name: "full", prefix: full.prefix, keyHash: full.hash, scopes: ALL_API_SCOPES } });
    const narrow = newApiKey();
    await rawPrisma.apiKey.create({ data: { tenantId: tenant.id, name: "narrow", prefix: narrow.prefix, keyHash: narrow.hash, scopes: ["learners:read", "learners:write"] } });

    const mk = (key: string, method: string, path: string, body?: unknown) =>
      new Request(`http://${host}/api/v1${path}`, {
        method,
        headers: { host, authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    const params = <T,>(p: T) => ({ params: Promise.resolve(p) });

    /* ───────────── API launch ───────────── */
    console.log("POST /v1/sso/launch");
    const ext = `STU-${t}`;
    const email = `ada-${t}@example.edu`;
    const noScope = await launch.POST(mk(narrow.key, "POST", "/sso/launch", { externalId: ext, email, courseIds: [course.id] }), params({}));
    check("courseIds without enrollments:write → 403 insufficient_scope", noScope.status === 403 && (await noScope.json()).error?.code === "insufficient_scope");
    check("…and nothing was written", (await rawPrisma.client.count({ where: { tenantId: tenant.id } })) === 0);

    const badCourse = await launch.POST(mk(full.key, "POST", "/sso/launch", { externalId: ext, email, courseIds: [draft.id] }), params({}));
    check("an unpublished course → 404 course_not_found", badCourse.status === 404 && (await badCourse.json()).error?.code === "course_not_found");
    check("…before the learner was created", (await rawPrisma.client.count({ where: { tenantId: tenant.id } })) === 0);

    const l1 = await launch.POST(
      mk(full.key, "POST", "/sso/launch", { externalId: ext, email, firstName: "Ada", courseIds: [course.id], groupIds: [group.id], profile: { headline: "Data analyst" }, redirectPath: "/courses" }),
      params({})
    );
    const l1j = await l1.json();
    check("launch creates → 201 with a one-time URL", l1.status === 201 && l1j.data?.created === true && String(l1j.data?.url).startsWith(`${origin}/api/auth/login-link?token=`), l1j);
    check("…enrolled on the course", l1j.data?.enrolled?.[0]?.courseId === course.id && l1j.data?.enrolled?.[0]?.created === true);
    check("…added to the group", l1j.data?.groupsAdded?.[0] === group.id);
    check("…managed externally by default", l1j.data?.learner?.managedExternally === true);
    const launched = await rawPrisma.client.findFirst({ where: { tenantId: tenant.id, externalId: ext } });
    check("…profile headline stored", (launched?.profileJson as { headline?: string } | null)?.headline === "Data analyst", launched?.profileJson);

    const l2 = await launch.POST(mk(full.key, "POST", "/sso/launch", { externalId: ext, email, lastName: "Okafor", courseIds: [course.id], groupIds: [group.id] }), params({}));
    const l2j = await l2.json();
    check("second launch refreshes (created false, no new enrolment or membership)", l2.status === 201 && l2j.data?.created === false && l2j.data?.enrolled?.[0]?.created === false && l2j.data?.groupsAdded?.length === 0, l2j);
    check("…and updated the name", l2j.data?.learner?.lastName === "Okafor");

    console.log("POST /v1/learners/{id}/sign-out");
    const lid = launched!.id;
    const future = new Date(Date.now() + 3600_000);
    await rawPrisma.session.createMany({
      data: [
        { id: `s1-${t}-${Math.random()}`, userId: lid, userType: "CLIENT", tenantId: tenant.id, expiresAt: future },
        { id: `s2-${t}-${Math.random()}`, userId: lid, userType: "CLIENT", tenantId: tenant.id, expiresAt: future },
      ],
    });
    const so = await signOut.POST(mk(full.key, "POST", `/learners/${lid}/sign-out`), params({ id: lid }));
    const soj = await so.json();
    check("sign-out ends both live sessions", so.status === 200 && soj.data?.sessionsRevoked === 2, soj);
    check("…none left live", (await rawPrisma.session.count({ where: { userId: lid, revokedAt: null } })) === 0);

    console.log("PATCH /v1/learners/{id}");
    const p1 = await learnerRoute.PATCH(mk(full.key, "PATCH", `/learners/${lid}`, { managedExternally: false, profile: { location: "Lagos" } }), params({ id: lid }));
    const p1j = await p1.json();
    check("managedExternally can be switched off", p1.status === 200 && p1j.data?.managedExternally === false, p1j);
    const afterPatch = await rawPrisma.client.findUnique({ where: { id: lid } });
    check("profile patch merges (location set, headline kept)", (afterPatch?.profileJson as Record<string, unknown>)?.location === "Lagos" && (afterPatch?.profileJson as Record<string, unknown>)?.headline === "Data analyst", afterPatch?.profileJson);
    const p2 = await learnerRoute.PATCH(mk(full.key, "PATCH", `/learners/${lid}`, { profile: { links: { website: "http://insecure.example" } } }), params({ id: lid }));
    check("an http:// profile link → 400 validation_error", p2.status === 400 && (await p2.json()).error?.code === "validation_error");

    /* ───────────── through the running server ───────────── */
    const server = serverFromArgs();
    if (!server) {
      console.log("\n(skipping the HTTP checks: pass --server http://127.0.0.1:3012 with a dev server on this database)");
    } else {
      const token = (claims: Record<string, unknown>, key = secret) =>
        signSsoToken({ aud: origin, iat: nowSec(), exp: nowSec() + 120, jti: `${Math.random()}`, ...claims }, key);
      const ssoReason = (r: { location: string | null }) => (r.location ? new URL(r.location, origin).searchParams.get("sso") : null);

      console.log("GET /api/sso/token");
      const b = new Browser(server, host);
      const sub = `P-${t}`;
      const tk = token({ sub, email: `bola-${t}@example.edu`, first_name: "Bola", courses: [course.slug, "no-such-course"], groups: ["Year 10"], redirect: "/courses" });
      const r1 = await b.get(`/api/sso/token?token=${encodeURIComponent(tk)}`);
      check("valid token → 303 to the redirect claim", r1.status === 303 && r1.location === `${origin}/courses`, { status: r1.status, location: r1.location, body: r1.body.slice(0, 200) });
      check("…sets the learner session cookie", b.cookies.has("__mt-client-session"));
      const bola = await rawPrisma.client.findFirst({ where: { tenantId: tenant.id, externalId: sub } });
      check("…created the learner (JIT), managed externally", !!bola && bola.managedExternally === true && bola.firstName === "Bola");
      check("…enrolled by slug, skipping the unknown course", (await rawPrisma.enrollment.count({ where: { clientId: bola?.id ?? "" } })) === 1);
      check("…joined the group by name", (await rawPrisma.clientGroupMembership.count({ where: { clientId: bola?.id ?? "", groupId: group.id } })) === 1);
      check("…a live session row exists", (await rawPrisma.session.count({ where: { userId: bola?.id ?? "", revokedAt: null } })) === 1);
      const audit = await rawPrisma.activityLog.findFirst({ where: { tenantId: tenant.id, action: "auth.client_portal_sso", actorId: bola?.id } });
      check("…audited auth.client_portal_sso", !!audit);

      const dash = await b.get("/dashboard");
      check("the session works: /dashboard is not a redirect to sign-in", dash.status === 200 || (dash.status >= 300 && dash.status < 400 && !String(dash.location).includes("/auth/login")), { status: dash.status, location: dash.location });

      const replay = await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(tk)}`);
      check("the same token again → sso=used", replay.status === 303 && ssoReason(replay) === "used", replay.location);

      const forged = await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub, email: "x@example.edu" }, "wrong-secret"))}`);
      check("wrong secret → sso=bad_signature", ssoReason(forged) === "bad_signature", forged.location);
      const recorded = await rawPrisma.tenantIntegration.findUnique({ where: { id: integration.id } });
      check("…recorded on the connection for the admin", (recorded?.lastError ?? "").includes("signature"), recorded?.lastError);

      const elsewhere = await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub, aud: "https://other.prismalms.com" }))}`);
      check("token for another academy → sso=wrong_audience", ssoReason(elsewhere) === "wrong_audience", elsewhere.location);

      const posted = await new Browser(server, host).request("POST", "/api/sso/token", {
        body: `token=${encodeURIComponent(token({ sub, redirect: "https://evil.example/" }))}`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      check("POST form works; an off-site redirect falls back to /dashboard", posted.status === 303 && posted.location === `${origin}/dashboard`, posted.location);

      const renamed = await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub, first_name: "Bolanle" }))}`);
      const bola2 = await rawPrisma.client.findUnique({ where: { id: bola!.id } });
      check("a later token refreshes the learner's name (no email needed)", renamed.status === 303 && bola2?.firstName === "Bolanle", renamed.location);

      // An account made by hand, no externalId yet: the portal adopts it by email.
      const handMade = await rawPrisma.client.create({ data: { tenantId: tenant.id, email: `chidi-${t}@example.edu`, firstName: "Chidi" } });
      await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub: `C-${t}`, email: handMade.email }))}`);
      const adopted = await rawPrisma.client.findUnique({ where: { id: handMade.id } });
      check("an existing learner with the same email is linked, not duplicated", adopted?.externalId === `C-${t}` && (await rawPrisma.client.count({ where: { tenantId: tenant.id, email: handMade.email } })) === 1);

      await rawPrisma.client.update({ where: { id: handMade.id }, data: { status: "SUSPENDED" } });
      const susp = await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub: `C-${t}` }))}`);
      check("suspended learner → sso=suspended", ssoReason(susp) === "suspended", susp.location);

      await rawPrisma.tenantIntegration.update({ where: { id: integration.id }, data: { configJson: { ...portalConfig, jit: false, allowEnrol: false } } });
      const noJit = await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub: `NEW-${t}`, email: `new-${t}@example.edu` }))}`);
      check("JIT off: unknown learner → sso=no_account", ssoReason(noJit) === "no_account", noJit.location);
      check("…and nobody was created", (await rawPrisma.client.count({ where: { tenantId: tenant.id, externalId: `NEW-${t}` } })) === 0);
      await new Browser(server, host).get(`/api/sso/token?token=${encodeURIComponent(token({ sub, courses: [course2.id] }))}`);
      check("allowEnrol off: the courses claim is ignored", (await rawPrisma.enrollment.count({ where: { clientId: bola!.id, courseId: course2.id } })) === 0);

      console.log("sign-in page and remote login");
      const login = await new Browser(server, host).get("/auth/login");
      check("sign-in page shows “Continue with Test Portal”", login.status === 200 && login.body.includes("Continue with") && login.body.includes("Test Portal"), login.status);
      await rawPrisma.tenantIntegration.update({ where: { id: integration.id }, data: { configJson: { ...portalConfig, autoRedirect: true } } });
      const nb = new Browser(server, host);
      const auto = await nb.get("/auth/login?next=%2Fcourses");
      // app/c/loading.tsx streams the page, so Next sends redirect() as an
      // in-page redirect (router + <meta refresh>) rather than a 3xx.
      const hopTarget = "/api/sso/portal-login?next=%2Fcourses";
      const redirected =
        (auto.status >= 300 && auto.status < 400 && String(auto.location).includes(hopTarget)) ||
        (auto.status === 200 && auto.body.includes("__next-page-redirect") && auto.body.includes(hopTarget));
      check("auto-redirect: sign-in page → the hop route", redirected, { s: auto.status, l: auto.location });
      const hop = await nb.get("/api/sso/portal-login?next=%2Fcourses");
      const expectedReturn = encodeURIComponent(`${origin}/courses`);
      check("hop → the portal's login URL with return_to", hop.status === 303 && hop.location === `https://portal.example.test/login?return_to=${expectedReturn}`, hop.location);
      const loop = await nb.get("/api/sso/portal-login?next=%2Fcourses");
      check("straight back without signing in → the academy's own form (loop guard)", loop.status === 303 && String(loop.location).includes("local=1") && ssoReason(loop) === "portal_loop", loop.location);
      const manual = await nb.get("/api/sso/portal-login?manual=1");
      check("the button (manual=1) still goes to the portal", manual.status === 303 && String(manual.location).startsWith("https://portal.example.test/login"), manual.location);
      const localForm = await new Browser(server, host).get("/auth/login?local=1");
      check("?local=1 shows the form even with auto-redirect on", localForm.status === 200 && !localForm.body.includes("__next-page-redirect"));
      const linkError = await new Browser(server, host).get("/auth/login?link=expired");
      check("a failed sign-in link stays on the page to be read", linkError.status === 200 && !linkError.body.includes("__next-page-redirect"));

      console.log("logout");
      const lb = new Browser(server, host);
      await lb.get(`/api/sso/token?token=${encodeURIComponent(token({ sub }))}`);
      const out = await lb.json("POST", "/api/auth/logout", {});
      check("POST /api/auth/logout → redirectTo = the portal's logout URL", out.status === 200 && (out.json.data as { redirectTo?: string })?.redirectTo === portalConfig.logoutUrl, out.json);

      const fb = new Browser(server, host);
      await fb.get(`/api/sso/token?token=${encodeURIComponent(token({ sub }))}`);
      const live = await rawPrisma.session.count({ where: { userId: bola!.id, revokedAt: null } });
      const fc = await fb.get(`/api/sso/logout?return_to=${encodeURIComponent("https://portal.example.test/after")}`);
      check("front-channel logout returns to the portal's host", fc.status === 303 && fc.location === "https://portal.example.test/after", fc.location);
      check("…and ended that session", (await rawPrisma.session.count({ where: { userId: bola!.id, revokedAt: null } })) === live - 1);
      const evil = await new Browser(server, host).get(`/api/sso/logout?return_to=${encodeURIComponent("https://evil.example/")}`);
      check("return_to on another host → the sign-in form (no open redirect)", evil.status === 303 && String(evil.location).startsWith(`${origin}/auth/login`), evil.location);
    }
  } finally {
    // Everything hangs off the tenant (cascade); audit rows and sessions do not.
    const clients = await rawPrisma.client.findMany({ where: { tenantId: tenant.id }, select: { id: true } });
    await rawPrisma.session.deleteMany({ where: { tenantId: tenant.id } });
    await rawPrisma.session.deleteMany({ where: { userId: { in: clients.map((c) => c.id) } } });
    await rawPrisma.activityLog.deleteMany({ where: { tenantId: tenant.id } });
    await rawPrisma.ssoTokenReplay.deleteMany({ where: { tenantId: tenant.id } });
    await rawPrisma.loginLinkToken.deleteMany({ where: { tenantId: tenant.id } });
    await rawPrisma.tenant.delete({ where: { id: tenant.id } });
    console.log("  (throwaway academy removed)");
  }

  console.log(failed ? `\nverify:portal-sso — ${failed} check(s) FAILED` : "\nverify:portal-sso — all checks passed");
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
