/**
 * npm run verify:managed-account -- --server http://127.0.0.1:3012
 *
 * A learner whose account the academy's portal owns (Client.managedExternally)
 * cannot change it inside the academy, and one who is not managed still can.
 * Runs against a dev server on the same database (APP_DOMAIN must match the
 * server's), in a throwaway academy deleted in `finally`.
 *
 *  - PATCH /api/client/profile → 403 account_managed_externally (unmanaged: 200)
 *  - presign a profile photo → 403; an assignment upload is not blocked by it
 *  - POST /api/auth/change-password → 403
 *  - POST /api/auth/forgot-password → the usual 200, but no reset token is made
 *  - POST /api/auth/reset-password with a token made earlier → 403
 *  - admin reset of a managed learner → 409
 *  - /profile renders read-only with the "managed by" banner and account link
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
  const server = serverFromArgs();
  if (!server) {
    console.log("verify:managed-account needs a running dev server: --server http://127.0.0.1:3012");
    process.exit(1);
  }
  const { rawPrisma } = await import("../lib/db/raw-client");
  const { sealSecrets } = await import("../lib/integrations/store");
  const { newSigningSecret } = await import("../lib/integrations/portal-sso");
  const { signSsoToken } = await import("../lib/auth/sso-token");
  const { hashOpaqueToken, newOpaqueToken } = await import("../lib/auth/tokens");
  const { hashPassword } = await import("../lib/auth/password");
  const { tenantHttpOrigin } = await import("../lib/url/tenant");
  const { env } = await import("../lib/env");

  const t = newTag();
  const slug = `zz-man-${t}`;
  const host = `${slug}.${env.APP_DOMAIN}`;
  const origin = tenantHttpOrigin(slug);
  // Onboarding marked done, or every admin page sends the owner to the wizard.
  const tenant = await rawPrisma.tenant.create({
    data: { slug, name: "Managed account verify (temporary)", settingsJson: { onboarding: { completedAt: new Date().toISOString(), completedSteps: [] } } },
  });
  const secret = newSigningSecret();
  try {
    await rawPrisma.tenantIntegration.create({
      data: {
        tenantId: tenant.id,
        provider: "portal_sso",
        name: "Westfield Portal",
        configJson: { accountUrl: "https://portal.example.test/account", jit: true, markManaged: true },
        secretsEnc: sealSecrets(tenant.id, "portal_sso", { signingSecret: secret }),
      },
    });
    const signIn = async (b: Browser, sub: string, email: string) => {
      const tk = signSsoToken({ aud: origin, iat: nowSec(), exp: nowSec() + 120, jti: `${Math.random()}`, sub, email }, secret);
      return b.get(`/api/sso/token?token=${encodeURIComponent(tk)}`);
    };

    console.log("managed learner (signed in through the portal)");
    const b = new Browser(server, host);
    const email = `ada-${t}@example.edu`;
    const s = await signIn(b, `M-${t}`, email);
    check("signed in through the portal", s.status === 303 && b.cookies.has("__mt-client-session"), s.location);
    const managed = await rawPrisma.client.findFirst({ where: { tenantId: tenant.id, externalId: `M-${t}` } });
    check("…and marked managed", managed?.managedExternally === true);

    const prof = await b.json("PATCH", "/api/client/profile", { section: "basics", value: { displayName: "Changed" } });
    check("profile edit → 403 account_managed_externally", prof.status === 403 && prof.json.error?.code === "account_managed_externally", prof.json);
    const photo = await b.json("POST", "/api/client/uploads/presign", { kind: "avatar", contentType: "image/png", contentLength: 1000 });
    check("profile photo upload → 403", photo.status === 403 && photo.json.error?.code === "account_managed_externally", photo.json);
    const sub = await b.json("POST", "/api/client/uploads/presign", { kind: "submission", contentType: "application/pdf", contentLength: 1000 });
    check("assignment upload is not blocked by it", sub.json.error?.code !== "account_managed_externally", sub.json);
    const cp = await b.json("POST", "/api/auth/change-password", { currentPassword: "x", newPassword: "A-strong-Passw0rd!", surface: "tenant_client" });
    check("change password → 403", cp.status === 403 && cp.json.error?.code === "account_managed_externally", cp.json);

    const before = await rawPrisma.passwordResetToken.count({ where: { userId: managed!.id } });
    const fp = await new Browser(server, host).json("POST", "/api/auth/forgot-password", { email, surface: "tenant_client" });
    check("forgot password answers as usual (no account leak)", fp.status === 200, fp.json);
    check("…but makes no reset token for a managed learner", (await rawPrisma.passwordResetToken.count({ where: { userId: managed!.id } })) === before);

    const raw = newOpaqueToken();
    await rawPrisma.passwordResetToken.create({ data: { tokenHash: hashOpaqueToken(raw), userType: "CLIENT", userId: managed!.id, tenantId: tenant.id, expiresAt: new Date(Date.now() + 3600_000) } });
    const rp = await new Browser(server, host).json("POST", "/api/auth/reset-password", { token: raw, password: "A-strong-Passw0rd!" });
    check("a reset link made earlier → 403", rp.status === 403 && rp.json.error?.code === "account_managed_externally", rp.json);
    check("…and no password was set", (await rawPrisma.client.findUnique({ where: { id: managed!.id } }))?.passwordHash === null);

    const page = await b.get("/profile");
    check("/profile renders", page.status === 200, page.status);
    check("…with the managed-by banner", page.body.includes("Your account is managed by") && page.body.includes("Westfield Portal"));
    check("…and the Manage account link", page.body.includes("https://portal.example.test/account"));

    console.log("unmanaged learner (same academy)");
    const plainEmail = `bola-${t}@example.edu`;
    const plain = await rawPrisma.client.create({ data: { tenantId: tenant.id, email: plainEmail, firstName: "Bola", passwordHash: await hashPassword("Start-Passw0rd!x") } });
    const pb = new Browser(server, host);
    const login = await pb.json("POST", "/api/auth/login", { email: plainEmail, password: "Start-Passw0rd!x", surface: "tenant_client" });
    check("password sign-in works", login.status === 200 && pb.cookies.has("__mt-client-session"), login.json);
    const plainProf = await pb.json("PATCH", "/api/client/profile", { section: "basics", value: { displayName: "Bola B" } });
    check("profile edit → 200", plainProf.status === 200, plainProf.json);
    const plainPage = await pb.get("/profile");
    check("/profile has no managed-by banner", plainPage.status === 200 && !plainPage.body.includes("Your account is managed by"));

    console.log("academy staff");
    const ownerEmail = `owner-${t}@example.edu`;
    const ownerPassword = "Owner-Passw0rd!x";
    await rawPrisma.tenantUser.create({ data: { tenantId: tenant.id, email: ownerEmail, passwordHash: await hashPassword(ownerPassword), mustChangePassword: false, isOwner: true, firstName: "Owner" } });
    const ab = new Browser(server, host);
    const al = await ab.json("POST", "/api/auth/login", { email: ownerEmail, password: ownerPassword, surface: "tenant_admin" });
    check("owner signs in", al.status === 200, al.json);
    const list = await ab.get("/admin/clients");
    check("learner list marks the managed learner “Portal”", list.status === 200 && list.body.includes(">Portal<"), list.status);
    const detail = await ab.get(`/admin/clients/${managed!.id}`);
    check("detail page says who manages the account", detail.status === 200 && detail.body.includes("Account managed by") && detail.body.includes("Westfield Portal"), detail.status);
    check("…and offers no password reset", !detail.body.includes("Reset password") && detail.body.includes("Hand back to the academy"));
    const adminReset = await ab.json("POST", `/api/tenant/clients/${managed!.id}/reset-password`, {});
    check("admin password reset of a managed learner → 409", adminReset.status === 409 && adminReset.json.error?.code === "account_managed_externally", adminReset.json);
    const handBack = await ab.json("POST", `/api/tenant/clients/${managed!.id}/managed`, { managed: false });
    check("hand the account back → managedExternally false", handBack.status === 200 && (handBack.json.data as { managedExternally?: boolean })?.managedExternally === false, handBack.json);
    const audited = await rawPrisma.activityLog.findFirst({ where: { tenantId: tenant.id, actorType: "TENANT_USER", targetId: managed!.id } });
    check("…audited as the staff member", !!audited, audited);
    const nowEditable = await b.json("PATCH", "/api/client/profile", { section: "basics", value: { displayName: "Ada O" } });
    check("the learner can edit their profile again", nowEditable.status === 200, nowEditable.json);
    const detail2 = await ab.get(`/admin/clients/${managed!.id}`);
    check("detail page shows the reset button again", detail2.body.includes("Reset password") && !detail2.body.includes("Account managed by"));
    const again = await ab.json("POST", `/api/tenant/clients/${managed!.id}/managed`, { managed: true });
    check("staff can hand it to the portal again", again.status === 200 && (again.json.data as { managedExternally?: boolean })?.managedExternally === true, again.json);
    const learnerTry = await b.json("POST", `/api/tenant/clients/${managed!.id}/managed`, { managed: false });
    check("a learner cannot call the staff route", learnerTry.status === 401 || learnerTry.status === 403, learnerTry.status);
    void plain;
  } finally {
    const clients = await rawPrisma.client.findMany({ where: { tenantId: tenant.id }, select: { id: true } });
    const ids = clients.map((c) => c.id);
    await rawPrisma.session.deleteMany({ where: { userId: { in: ids } } });
    await rawPrisma.passwordResetToken.deleteMany({ where: { userId: { in: ids } } });
    await rawPrisma.activityLog.deleteMany({ where: { tenantId: tenant.id } });
    await rawPrisma.ssoTokenReplay.deleteMany({ where: { tenantId: tenant.id } });
    await rawPrisma.tenant.delete({ where: { id: tenant.id } });
    console.log("  (throwaway academy removed)");
  }
  console.log(failed ? `\nverify:managed-account — ${failed} check(s) FAILED` : "\nverify:managed-account — all checks passed");
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
