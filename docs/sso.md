# Single sign-on from an academy's own portal

An academy often runs beside its own system: a school portal, an HR system or a CRM. Learners already signed in there can open the academy without a second password, and the portal can own their account.

The academy sets this up in **Integrations → Your portal (signed token)**. The LMS generates the signing secret and shows it once (it can be rotated). Staff never paste one in. Only one portal connection is allowed per academy.

| Setting | What it does |
|---|---|
| Portal name | Shown to learners: "Continue with …", "Your account is managed by …". |
| Login URL | Learners who need to sign in are sent here, with `?return_to=<academy URL>`. |
| Logout URL | Where learners land after signing out of the academy. |
| Manage-account URL | Linked from the learner's profile when the portal owns the account. |
| Send signed-out learners straight to the login URL | Skip the academy's own sign-in page. That page stays reachable at `/auth/login?local=1`. |
| Create learner accounts on first sign-in | Off: the token must name a learner who already exists. |
| Let the token enrol learners | Use the token's `courses` and `groups` claims. |
| Your portal owns these accounts (on by default) | Learners signed in this way get a read-only account in the academy. |

Code: `lib/integrations/portal-sso.ts` (settings, URLs), `lib/auth/sso-token.ts` (token checks), `app/api/sso/**` (endpoints), `lib/learners/provision.ts` (create, refresh, enrol).

## 1. Signed-token redirect

The portal's server builds a token and redirects the browser to:

```
GET  https://<academy>/api/sso/token?token=<token>
POST https://<academy>/api/sso/token        (form field "token", for long tokens)
```

The token is the JWT compact form `base64url(header).base64url(payload).base64url(signature)`, signed with HMAC-SHA256 using the signing secret, taken as its UTF-8 text. Any language can make one in about ten lines without a JWT library. The in-app reference (Developers → Docs → Single sign-on) has Node.js, PHP and Python samples, and `npm run verify:sso-token` runs the Node.js sample against the checker.

The header must be `{"alg":"HS256","typ":"JWT"}` (`typ` may be left out). `alg: none`, `RS256` and other algorithms are refused, and so is any `crit` header.

| Claim | Required | Meaning |
|---|---|---|
| `aud` | yes | The academy: `https://slug.prismalms.com`, the bare host, or the slug. |
| `sub` | yes | The portal's id for the learner, kept as `Client.externalId`. |
| `iat`, `exp` | yes | Unix seconds. `exp - iat` ≤ 300. Up to 60 s of clock skew is allowed. |
| `jti` | yes | Random; each token is accepted once (`SsoTokenReplay`). |
| `email` | to create | Needed to create the learner. It also links an existing account that has the same email but no `externalId` yet. |
| `first_name` / `given_name`, `last_name` / `family_name`, `phone` / `phone_number` | no | Updated on every sign-in. |
| `profile` | no | `{ displayName, headline, bio, location, dateOfBirth, links: { website, linkedin, github, x } }`. Merged into the learner's profile. Links must be https. |
| `courses`, `groups` | no | Arrays (or comma lists) of course ids or slugs, and group ids, external ids or exact names. Only used when "Let the token enrol learners" is on. Unknown entries are skipped and logged. |
| `redirect` | no | Where to land: a learner path (`/courses/intro-to-sql`) or a full URL on the academy (the `return_to` the portal received). Anything else falls back to `/dashboard`. |

When a token is accepted, the learner is created or refreshed, enrolled if allowed, and given an ordinary learner session (an opaque `Session` row and an HttpOnly cookie). Any previous learner session in that browser is replaced. The sign-in is audited as `auth.client_portal_sso`.

When a token fails, the learner is sent to `/auth/login?builtin=1&sso=<reason>`, which shows a plain message. The reason is also stored on the connection, so staff can see it in Integrations.

| Reason | Cause |
|---|---|
| `malformed`, `bad_header` | Not a compact token, or not HS256. |
| `bad_signature` | Wrong secret (or it was rotated), or the token was edited. |
| `wrong_audience` | Signed for another academy. |
| `expired`, `not_yet_valid`, `lifetime_too_long`, `missing_claim` | The time claims or a required claim are wrong. |
| `used` | The `jti` was already used. |
| `no_account` | Account creation is off and no learner matches. |
| `suspended` | The learner is suspended in the academy. |
| `conflict` | The email belongs to a different learner (another `externalId`). |

## 2. One call from the portal's server

Portals that would rather not sign tokens can use the Developer API (an API key with `learners:write`):

```
POST /api/v1/sso/launch
{ "externalId": "STU-00123", "email": "ada@example.com", "firstName": "Ada",
  "courseIds": ["intro-to-sql"], "groupIds": ["Year 10"], "redirectPath": "/courses/intro-to-sql",
  "managedExternally": true, "expiresInMinutes": 5 }
→ 201 { data: { learner, created, url, expiresAt, enrolled: [...], groupsAdded: [...] } }
```

`courseIds` also needs `enrollments:write`, and `groupIds` needs `groups:write`. Unknown or unpublished courses give a 404 before anything is written. `url` is a one-time sign-in link; redirect the learner to it. MCP clients have the same call as the `launch_learner_session` tool.

## 3. Signing in and out through the portal

- **Sign-in page.** With a login URL set, `/auth/login` shows "Continue with {portal}". The button goes to `/api/sso/portal-login`, which sends the learner to the login URL with `return_to`. With auto-redirect on, the page goes there by itself. A short-lived cookie stops a loop: a learner who comes straight back without a token gets the academy's own form with a note (`sso=portal_loop`).
- **Sign-out.** A learner who signs out is sent to the logout URL (or, with auto-redirect on, to the local form, so they are not signed straight back in).
- **Front-channel logout.** The portal can open `https://<academy>/api/sso/logout?return_to=<url>` in the learner's browser. This ends that session, then redirects to `return_to` if it is on the host of the login, logout or account URL. Otherwise it goes to the academy's sign-in page.
- **Back-channel logout.** `POST /api/v1/learners/{id}/sign-out` ends every session the learner has. MCP: `sign_out_learner`.

## 4. Accounts the portal owns (`Client.managedExternally`)

A managed learner's account is read-only in the academy. The checks are on the server:

- `PATCH /api/client/profile`, profile photo and document uploads, and `POST /api/auth/change-password` return `403 account_managed_externally`.
- `POST /api/auth/forgot-password` answers exactly as usual but sends no email, so it reveals nothing. A reset link issued earlier is refused (`403`).
- An admin password reset returns `409 account_managed_externally`.
- Managed learners are never forced to change a password at sign-in.

The learner's profile page shows "Your account is managed by {portal}", with a link to the manage-account URL, and no edit controls.

The portal changes the account through token claims on the next sign-in, or through `PATCH /api/v1/learners/{id}` and `PUT /api/v1/learners/by-external-id/{externalId}`, which accept `profile` and `managedExternally`.

Staff see a "Portal" badge in the learner list. On the learner's page they can hand the account back to the academy, or hand it to the portal (`POST /api/tenant/clients/{id}/managed`, audited). If "Your portal owns these accounts" is on, the next portal sign-in marks the account as managed again.

## Verification

- `npm run verify:sso-token`: pure checks of the token rules, the URL rules and the docs sample.
- `npm run verify:portal-sso -- --server http://127.0.0.1:<port>`: the API launch, sign-out and learner PATCH handlers. With `--server` it also covers the token endpoint, the sign-in page, remote login and logout, run against a dev server on the same database.
- `npm run verify:managed-account -- --server http://127.0.0.1:<port>`: the read-only guards and the staff hand-back.

The scripts with `--server` need `APP_DOMAIN` to match the server's (for example `localhost:3012`). Each one creates a throwaway academy and deletes it afterwards.
