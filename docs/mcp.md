# Academy MCP server

Every academy has its own [Model Context Protocol](https://modelcontextprotocol.io) server. With it, an AI agent such as Claude Code, Codex or Cursor can run the academy through the Developer API. The most common job is building a complete course: modules, rich lessons, uploaded and captioned videos, quizzes, exams and certificates.

```
https://<academy>.prismalms.com/api/mcp      (also https://prismalms.com/api/mcp — the key picks the academy)
Authorization: Bearer plms_live_…
Transport: Streamable HTTP, stateless, JSON responses (POST only; GET/DELETE → 405)
```

## Connect

1. **Create a key.** In the admin, go to Developers → **AI agents (MCP)** and choose **Create agent key**. This uses the *AI course author* preset and allows 600 requests a minute. Put the key in an environment variable called `PRISMA_LMS_KEY` on the machine that runs the agent, and never paste it into a chat.
2. **Add the server to your client:**

| Client | Configuration |
|---|---|
| Claude Code | `claude mcp add --transport http prisma-lms https://<academy>.prismalms.com/api/mcp --header "Authorization: Bearer $PRISMA_LMS_KEY"` |
| Codex | `~/.codex/config.toml`:<br>`[mcp_servers.prisma-lms]`<br>`url = "https://<academy>.prismalms.com/api/mcp"`<br>`bearer_token_env_var = "PRISMA_LMS_KEY"` |
| Cursor | `.cursor/mcp.json`: `{"mcpServers":{"prisma-lms":{"url":"…/api/mcp","headers":{"Authorization":"Bearer ${env:PRISMA_LMS_KEY}"}}}}` |

OAuth is not supported. Connectors that only offer OAuth, such as the claude.ai or ChatGPT web apps, can't connect yet.

## What the server offers

- **Tools.** There is one tool per Developer API operation, defined in `lib/api/v1/operations.ts` (`name` is the tool name). Two tools go beyond the REST operations:
  - `get_authoring_guide`
  - `wait_for_media`, which waits up to about 50 s until a library item is `READY` or `FAILED`

  `tools/list` shows only the tools the key's scopes allow.
- **Resources:**
  - `lms://guide/authoring`: lesson HTML blocks and rules, the video workflow, assessment rules
  - `lms://schema/course-import`: the JSON Schema of `import_course_content`
  - `lms://guide/question-types`
- **Prompt:** `build_course` (topic, audience, modules).
- **Instructions.** `initialize` returns a short workflow that clients put in front of the model.

## How a tool call runs

`app/api/mcp/route.ts` authenticates the key with the same `authenticateKey` that `/api/v1` uses. That covers the hash lookup, revoked or expired keys, the IP allowlist, the academy's status, and requiring the academy host to match the key.

A tool call is then **replayed through the REST handler** (`lib/mcp/server.ts`). The call becomes an internal `Request` to `/api/v1/...` with the same `Authorization`, `Host` and client IP headers, plus `x-api-transport: mcp`. As a result, scopes, the rate limit, idempotency, the audit log and the request log apply exactly as they do for REST. Request logs record `transport = "mcp"`.

## Building a course (the order agents follow)

1. Call `get_authoring_guide`.
2. Create the structure. Either:
   - `create_course` → `create_module` → `create_lesson` (HTML is sanitized on save; heading ids are added), or
   - send everything at once with `import_course_content`.
3. Add each video:
   - `create_media_upload` returns presigned part URLs.
   - `curl -X PUT --upload-file` each part. ETags are not needed: completion reads the part list back from storage.
   - Call `complete_media_upload`.
   - Call `wait_for_media` until the item is `READY`. Videos are processed into HLS at 720p, 480p and 360p.
   - Call `add_caption_track` with WebVTT text.
   - Call `create_lesson` with `contentType: "FILE"` and the `libraryItemId`.
   - For a public direct-file URL, call `import_media_from_url` instead of uploading. YouTube and Vimeo stay `VIDEO_URL` lessons.
4. Build each quiz: `create_question_bank` → `create_question` (`list_question_types` gives the shapes; `source` links a question to its lesson) → `create_quiz` → `set_quiz_questions` → a `QUIZ` lesson.
5. Set the thumbnail: `create_course_thumbnail_upload` → PUT the image → `update_course {thumbnailKey}`.
6. Publish: `check_course_readiness` → `publish_course`. Publishing is refused with `not_ready` while readiness reports errors, unless `force` is set.

## Analytics

A key with `analytics:read` (the *Read-only* preset includes it) sees five read-only tools for learner, course and cohort performance:

- `get_analytics_overview`: learners, enrolments, completion, quiz and exam results, certificates and a weekly series.
- `list_course_analytics` and `get_course_analytics`: per-course figures, then one course's lesson funnel (opened, completed, drop-off, video watch %), quiz results and at-risk count.
- `list_learner_analytics` and `get_learner_analytics`: per-learner figures and risk, then one learner across courses, quizzes, exams and assignments.

Every tool takes `from` / `to` (ISO date or date-time; default the last 30 days, at most 366) and `group_id` for a cohort, except `get_learner_analytics`. Figures named `…InPeriod`, plus `newEnrollments`, `activeLearners` and `weekly`, count only events in the period; the rest are snapshots of the state now. A learner is **at risk** when an unfinished enrolment on a published course is `inactive` (no lesson progress or quiz attempts for `inactive_days`, default 14), `not_started` (enrolled over 7 days, no lesson opened) or `failing_quizzes` (2+ failed attempts at one quiz, no pass). Suspended learners never are. The only time measure is video watch time; general time on page is not tracked.

The lists are sorted by computed figures, so `meta.nextCursor` is an opaque offset: pass it back with the same filters and sort. Everything is computed on request from grouped queries (`lib/analytics/load.ts` → the pure `lib/analytics/metrics.ts`). `npm run verify:analytics` checks the rules on synthetic data; add `-- --db` to also check them against a throwaway academy.

## Adding an operation

1. Add a route file under `app/api/v1/**` that uses `apiRoute({ scope }, handler)`. Put the business logic in a `lib/**` service.
2. Add an entry to `lib/api/v1/route-modules.ts`.
3. Add an entry to `OPERATIONS` (or `ADMIN_OPERATIONS`). The OpenAPI spec, the in-app docs and the MCP tool all come from that entry.
4. Run `npm run verify:api-ops`.

## Verifying

- `npm run verify:api-ops` needs no server. It checks registry consistency, the route map, OpenAPI, and tool filtering by scope.
- `npm run verify:mcp -- --base http://127.0.0.1:3010 [--tenant <slug>] [--video small.mp4]` runs against a live server. It checks auth, the handshake and scope filtering, then authors a full throwaway course through tool calls, with an optional upload and processing step. Everything it creates is deleted.
