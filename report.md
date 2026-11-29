# Prisma LMS — end-to-end browser test report

**Date:** 29 Nov 2026
**Method:** a real Chrome browser (Claude in Chrome), driving the UI the way each role would: clicks, typing, dialogs and keyboard shortcuts. Every page was also opened in a same-origin iframe sweep to catch render errors. Server behaviour was checked with curl and small `tsx` probes only where the browser could not show it (logs, database state, API keys).
**Target:** local dev server `127.0.0.1:3010` (Next 16.2.6, Turbopack) against the remote **dev** database (`prisma_lms`). Emails were captured by a local SMTP catcher on `:1025`.
**Roles covered:** marketing visitor → self-serve academy signup → academy owner, invited staff (Instructor), learner (self-registered via referral link), admin-created learner, external exam candidate (Exam ID + PIN), platform super admin, invited platform user.

---

## 1. Summary

| Area | Result |
|---|---|
| Marketing site + self-serve signup | Works |
| Academy onboarding wizard | Works, **but the time zone, theme and brand colour you pick are lost** (High) |
| Staff invite, roles, forgot/reset password | Works; nav shows every module to every role (High UX) |
| Course builder (modules, lessons, reorder, publish, share, preview) | **Was blocked: "Add lesson" crashed. Fixed.** |
| Question banks, AI question generation, quizzes, review links | Works (list refresh lag) |
| Learner journey (referral → register → enrol → lessons → quiz fail/pass → certificate) | Works end to end |
| CBT exams (build, candidates, PINs, publish, sit, live room, results) | Works; exam window pop-up gets blocked (Medium) |
| Assignments, grading, grades | Works (refresh lag) |
| Calendar, messages, notifications, inbox | Works; internal ID shown in a notification (Medium) |
| Developer API (`/api/v1`) | **Was completely broken (every call 500). Fixed.** |
| Integrations (calendar feed), webhooks UI | Works for what can run locally |
| Groups, programmes, fees, templates, custom roles, activity, settings | Works; learners can't see or pay fees (gap) |
| Website builder + public site | Works |
| Platform console (academies lifecycle, plans, users, analytics) | Works; academy list leaked on the login page (Medium); "optional" email required (Medium) |
| Phone width (390 px), key admin + learner pages | No horizontal overflow |
| Render sweep | 44 admin + 16 learner + 11 platform + 18 detail routes render without errors |

**Two blockers were found and fixed** (the code changes are in §2). Besides those, the run found **2 High, 10 Medium** and a long tail of Low/Minor issues (§3–4). Features that could not be exercised locally are listed in §6.

---

## 2. Code changes made (only where a blocker stopped the test)

### 2.1 "Add lesson" crashed the course page — `components/editor/lesson-nodes.ts`
- **Symptom:** clicking **Add lesson** replaced the course editor with *"Could not load this page — Maximum call stack size exceeded"* (from ProseMirror `ContentMatch.fillBefore` / `NodeType.createAndFill`, inside `<RichTextEditor>`). No new lesson could be created from the UI.
- **Cause:** `LessonContainer` (`group: "block"`, `content: "block+"`) had extension `priority: 1100`, above the paragraph's 1000. That made it the first node of the `block` group. An **empty** document (every new lesson) is filled with the first block type, so the editor created a `lessonContainer`, which needs a `block+`, which is another `lessonContainer`, and so on forever. Lessons that already have content never trigger the fill, which is why the HTTP-level `e2e:lifecycle` script never saw it.
- **Fix:** removed the extension priority. Precedence over `DesignedBlock` for `<aside>` is decided by the parse rule's own priority (110 vs 100), so it is unchanged.
- **Verified in the browser:** the dialog opens, a Callout block inserts, the HTML ↔ visual round trip keeps `<aside class="lesson-callout">` as an editable container, and the lesson saves.

### 2.2 Every Developer API call returned 500 — `lib/db/tenant-context.ts`
- **Symptom:** any request with a valid `Bearer plms_live_…` key returned `{"error":{"code":"server_error"}}`. The dev log showed `TenantScopeError: Query on tenant-scoped model "ApiUsage" with no resolvable request context (no ALS binding…)`. Request logging (`ApiRequestLog`) was silently failing the same way. The `verify:*` scripts pass under `tsx`, so it was never caught.
- **Cause:** `const storage = new AsyncLocalStorage()` was module-level. Turbopack instantiated `tenant-context` in more than one server chunk (the route chunk and the Prisma-extension chunk), so `runWithContext()` in `lib/api/v1/route.ts` bound one store while the Prisma guard's `getContext()` read another. Pages never noticed because the guard falls back to the session cookie or host. API-key requests deliberately have no fallback (`isApiKeyRequest` in `lib/db/resolve-context.ts`), so they always failed closed.
- **Fix:** keep the ALS instance on `globalThis` (`Symbol.for("prisma-lms.tenant-context-als")`), the same pattern the file already used for the bootstrap slot.
- **Verified after a server restart** (the cached Prisma client keeps the old closure until then): `/me`, `/learners`, `/courses`, `/enrollments`, `/exams`, `/exams/{id}/attempts`, `/quiz-attempts`, `/certificates/awards` and `/certificates/verify/{serial}` all return 200 with the right data. Scope (403), bad key (401), no key (401), wrong academy host (403) and rate-limit headers all behave correctly.
- **Action for you:** call `GET https://<academy>.prismalms.com/api/v1/me` in production with a real key. If it returns 500, this fix needs deploying (production bundles may or may not duplicate the module the same way).

Checks after the changes: `eslint` clean on both files, `tsc --noEmit` clean outside Next's generated `.next/` types, and `verify:gating`, `verify:sanitizer` and `verify:secret-box` all pass. Nothing is committed.

---

## 3. High

| # | Finding | Where | Recommendation |
|---|---|---|---|
| H1 | **Onboarding silently discards the time zone, theme and brand colour.** The wizard showed and "saved" Africa/Lagos, Ocean Breeze and Teal; the database ended with `timezone: "UTC"`, `themePreset: "modern-minimal"`, `primaryColor: "#0f172a"`. Every later step (course, payout, finish) resets them, and currency is reset to NGN and **all modules are re-enabled**. Proven: `tenantSettingsSchema.partial().parse({onboarding})` returns every default. | `app/api/tenant/settings/route.ts` (`settings: tenantSettingsSchema.partial()`), `lib/tenant/settings.ts` (fields with `.default()`; Zod 4 applies defaults inside `.partial()`) | Use a patch schema whose fields have **no defaults**, or merge only the keys present in the raw body, then validate the merged object with the full schema. The Settings page is unaffected because it sends every field. |
| H2 | **The sidebar shows every module to every role.** An Instructor sees Users, Billing, Settings, Roles, Developers and the rest; clicking one silently lands on Overview with no explanation. The trial "Upgrade your plan" banner also shows to staff without billing access. Server enforcement is correct (403s, redirects). | `app/admin/(dashboard)/layout.tsx` (`isOn` checks enabled modules only) | Filter the nav and page-finder entries by the actor's permissions; show a "you don't have access" page instead of a silent redirect. |

## 4. Medium

| # | Finding | Where / evidence | Recommendation |
|---|---|---|---|
| M1 | Exam lobby "Start the exam" calls `window.open` **after** `await import()` + `await apiPost('/start')`. The click's user activation had expired, so Chrome blocked the pop-up and showed the fallback link. The attempt timer was already running (about a minute lost). | `components/exam/exam-lobby.tsx` ~L142–160 | Open the window synchronously on click, then run the start call, or start in the same tab. |
| M2 | The exam-result notification shows learners an internal marker: *"Open My Exams to see it. [exam-result:cmx1fzgfa…]"*, filed as "Announcement". | `lib/exams/outcomes.ts` L57–66 | Store the dedupe key in its own column or metadata. |
| M3 | **Unauthenticated list of every academy.** The platform login's "Workspace" picker calls public `GET /api/auth/workspaces`, which returns the name and slug of all active academies. | `app/api/auth/workspaces/route.ts` | Ask the user for their academy address, or look up one exact slug/email with rate limiting. |
| M4 | Platform → New academy: leaving the academy "Email (optional)" blank fails with *"companyEmail: Invalid email address"* (raw key shown). | platform tenant create form + API | Turn `""` into `null` before validating; show friendly field errors. |
| M5 | The video "watch to the end" gate is satisfied by dragging the YouTube scrubber to the end, and it is client-side only. The server checks "watched" only for library FILE lessons. | `app/api/client/courses/[slug]/learn/route.ts` ~L333, `components/lesson/use-content-gate.ts` | Track watched time (YouTube/Vimeo player API) and enforce `VIDEO_URL` on the server, or label it honestly as "open the video". |
| M6 | No "invite learner" flow. Creating a learner sends nothing; the admin must press "Reset password", and the brand-new learner receives *"Your password was reset… You have been signed out everywhere"*. The page copy says "temporary password", but the email contains a link. | `/admin/clients/new`, `/admin/clients/[id]` | Send an "account created, set your password" email on create, like the staff invite. |
| M7 | Lists don't refresh after a successful change until you reload: question bank "Add N to bank" (stayed at 3, really 6), learner "Submit work" (form closed, still "0 of 1"), admin "Save mark" (still "Not marked"). | several client components using `router.refresh()` | Check in a production build; update local state optimistically or re-fetch after the change. |
| M8 | **Learners can't see or pay fees.** There is no fees page in the learner portal and no client fee API, but marketing says *"Take payment for courses and fees online"*. | product gap | Add "My fees" with an online checkout, or change the marketing copy. |
| M9 | The dev server had been running since before the last `prisma generate` (a stale Prisma client), and that masked how severe the API bug was. | environment | After schema changes, always restart dev; consider a startup check comparing the client hash. |
| M10 | Reset links and other auth links show a full form even when the token has already been used (the server rejects it correctly with `invalid_token`). | `/admin/auth/reset-password` | Validate the token on page load and show "This link has expired". |

## 5. Low / Minor (copy, polish, consistency)

**Auth & onboarding**
- The signup verification email says "Your sign-in code… Enter this code to sign in". It should say "verify your email".
- After a successful password reset you land on the login page with no confirmation message.
- A wrong 6-digit code opens a full "Something went wrong" modal instead of an inline error, and the OTP boxes aren't cleared, so retyping produced `036422`.
- The staff account menu has no "My profile" or "Change password" entries.
- The invite form says "a temporary password is sent", but the email contains a setup link (tenant and platform invites). The platform invite calls a Read-only user an "administrator account".
- The user detail page shows "Active" before the invitee has set a password; "Invited" would be clearer.
- The activity log labels accepting an invite as "Password reset"; the first entry reads "Tenant user update own details".
- The onboarding tagline isn't used on the default home hero.

**Course / quiz / exam**
- Esc or clicking outside closes "Add lesson" and loses the typed content without asking.
- "Update mark" doesn't prefill the existing mark and feedback.
- The finished-course state has no link to the certificate just earned. There's no public certificate verification page (the API has `/certificates/verify/{serial}`).
- Exam Paper tab: the "Total points" tile shows 0 while the section shows 6 pt.
- After publishing an exam, the Overview still shows the "Ready to publish?" checklist.
- The exam receipt shows the browser's local time while admin shows academy time.
- A quiz attempt's `submittedAt` is earlier than its `startedAt` (DB clock vs app clock).
- A date-only assignment due date shows "10:59 PM" rather than end of day.
- Free self-enrolment sends no "You're enrolled" email; admin and API enrolment do.
- The permission picker allows "modify" without "view", and its labels use internal words ("tenant users", "clients", "landing / site pages").

**Platform / admin**
- The Enterprise plan shows "NGN 0/mo" with an Upgrade button that fails with "Invalid subscription plan". It should say "Contact us".
- After activating a paid plan by hand, the tenant page still shows the old trial end date.
- The Plans table counts academies oddly (Trial 0, Starter 6).
- In the activity logs, "On" shows model names (`RoleTemplate`, `ClientGroup`), the platform log shows the raw academy ID instead of its name and "Platform user" instead of the person, and there's no filter or search.
- The platform tab title is duplicated: "Platform · Prisma LMS · Prisma LMS".
- The slug "already in use" check only runs on submit, and the error shows at the bottom of the form.
- Templates need hand-written JSON, and nothing visible uses an "email" template.
- The calendar feed text promises published exams, but an exam with no window set is left out. Assignment due dates aren't on the calendar.
- Reading a message in the inbox doesn't clear its bell notification.
- `/api/v1/<unknown>` returns the HTML 404 page instead of a JSON error.
- The learner dashboard greeting doesn't use the learner's name.

**Performance (dev only)**
- First compile of some routes took 40–270 s (`/profile` 274 s, `/calendar` 138 s, `/admin/course-payments` 73 s); warm loads are 2–4 s.
- The course editor and assignment pages spend 10–18 s on "Loading…" the first time.

---

## 6. Not tested, and why

| Feature | Reason |
|---|---|
| Subscription checkout, course/programme purchase, Monnify/Paystack/Flutterwave, payout bank account | Needs a bank account number and the provider's hosted card page; I don't enter those. Covered by `verify:monnify`. |
| Logo, thumbnail, library uploads, file-upload questions | S3/MinIO isn't configured on this machine. |
| Webhook delivery, Slack/Discord/Teams/Google Chat, Zoom, Google Calendar, SSO (Google/Entra/OIDC) | Needs external accounts or public endpoints; local URLs are (correctly) refused by `safe-fetch`. The webhook UI and validation were tested. |
| Strict lockdown (fullscreen) during a real sitting | Fullscreen can't be granted inside an automation-controlled tab; the attempt continued under Standard. The lockdown UI, settings and the live-room violation count were tested. |
| Offline exam sync (service worker) | Can't toggle the network from the page. The offline page did appear when the dev server restarted. |
| AI course builder, AI certificate design, AI site rewrite, essay AI marking | Only AI question generation was exercised, to save API credit. |
| Paid programme, exam sittings with IP ranges, CSV import/export, Safe Exam Browser | Time; pages render. |
| Academy **Archive** | Not reversible, so only suspend/restore was exercised. |
| Production (`prismalms.com`) | Out of scope; see §2.2 for the one production check to do. |

---

## 7. Recommendations (in priority order)

1. Deploy the two fixes in §2, after checking production `/api/v1` as described.
2. Fix H1 (settings defaults) before more academies onboard. Every academy onboarded since the wizard shipped probably has UTC and the default theme; consider a one-off check of `settingsJson` for academies created via onboarding.
3. Make the nav respect permissions (H2) and add a "no access" page.
4. Exam start (M1): open the exam window synchronously.
5. Remove the public academy list (M3) and fix the optional-email bug (M4).
6. Add a proper learner invite (M6) and an online "My fees" (M8), or adjust the marketing copy.
7. Add the scenarios that hid these bugs to the automated suite:
   - an empty-editor "Add lesson" in a browser test;
   - a key-authenticated `/api/v1/me` against the **running Next server**, not `tsx`;
   - an onboarding run that asserts the stored time zone and theme.
8. Work through the copy and polish list in §5. Most items are one-line fixes.

---

## 8. Test data left in the dev database

- Academy **`qa29`** (QA29 Academy): owner `owner-q29@e2e.test`, staff `staff-q29@e2e.test`, learners `learner-q29@e2e.test` and `learner2-q29@e2e.test`, external candidate Emeka, course *QA Web Fundamentals*, quiz, question bank, exam HTML101, certificate, assignment, event, message, learner group, programme, fee, site page, template, custom role, API key "QA reporting" (read-only; revoke it from Developers if you like).
- Academy **`qa29p`** (QA29 Platform Academy): created from the platform console, now on the Starter plan (activated by hand).
- Platform: hidden plan **"QA Hidden Plan"** (`qa-hidden`), invited platform user `ops-q29@e2e.test` (Read-only, setup not completed).
- All test passwords are generated test values; they are not reproduced here.

**Environment notes.** The dev server on port 3010 was restarted twice (the second time to load the ALS fix). It now runs in its own console window with output written to a log file in the session scratchpad; restart it normally whenever you like. `.env` `APP_DOMAIN=localhost:3001` makes email and calendar links point at port 3001 while the server runs on 3010.
