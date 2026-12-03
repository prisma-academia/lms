/**
 * npm run verify:mcp -- --base http://127.0.0.1:3010 [--tenant <slug>] [--video path/to/small.mp4]
 *
 * Drives the academy MCP server over real HTTP against a running dev server:
 * auth failures, initialize, scope-filtered tools/list, wrong-academy host,
 * then authors a throwaway course end to end through tool calls (course →
 * module → HTML lesson (sanitized) → question bank → question → quiz → quiz
 * lesson → readiness → publish), optionally uploading a small video
 * (create_media_upload → curl-style PUT → complete → wait_for_media →
 * captions → FILE lesson). A throwaway API key is created first; the key, the
 * course, bank, quiz and library item are deleted at the end.
 */
import "dotenv/config";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { request } from "node:http";
import { rawPrisma } from "../lib/db/raw-client";
import { newApiKey } from "../lib/api/v1/keys";
import { SCOPE_PRESETS } from "../lib/api/v1/scopes";

const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const BASE = arg("--base") ?? "http://127.0.0.1:3010";
const port = new URL(BASE).port;
const videoPath = arg("--video");

let failures = 0;
function check(ok: boolean, label: string, detail?: unknown) {
  if (ok) console.log(`  ok    ${label}`);
  else {
    failures++;
    console.log(`  FAIL  ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 400)}` : ""}`);
  }
}

/**
 * node:http, not fetch: undici replaces a custom Host header with the URL's
 * host, which would silently test the apex instead of the academy host.
 */
function httpCall(method: string, path: string, host: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  const u = new URL(path, BASE);
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { ...headers, host, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

let rpcId = 0;
async function rpc(host: string, key: string | null, method: string, params: Record<string, unknown> = {}) {
  const res = await httpCall(
    "POST",
    "/api/mcp",
    host,
    {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params })
  );
  const text = res.text;
  let body: { result?: Record<string, unknown>; error?: { code: number; message: string } } = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: { code: -1, message: text.slice(0, 300) } };
  }
  return { status: res.status, ...body };
}

async function tool<T = Record<string, unknown>>(host: string, key: string, name: string, a: Record<string, unknown> = {}) {
  const r = await rpc(host, key, "tools/call", { name, arguments: a });
  const result = r.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const text = result?.content?.[0]?.text ?? r.error?.message ?? "";
  if (result?.isError || r.error) return { ok: false as const, error: text };
  try {
    const parsed = JSON.parse(text) as { data: T; meta?: unknown };
    return { ok: true as const, data: parsed.data };
  } catch {
    return { ok: true as const, data: text as unknown as T };
  }
}

async function main() {
  const slug = arg("--tenant");
  const tenant = slug
    ? await rawPrisma.tenant.findUnique({ where: { slug } })
    : await rawPrisma.tenant.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
  if (!tenant) throw new Error("No tenant to test against (pass --tenant <slug>).");
  const other = await rawPrisma.tenant.findFirst({ where: { id: { not: tenant.id } } });
  const host = `${tenant.slug}.localhost:${port}`;
  console.log(`academy ${tenant.slug} via ${BASE} (Host: ${host})`);

  const { key, prefix, hash } = newApiKey();
  const apiKey = await rawPrisma.apiKey.create({
    data: {
      tenantId: tenant.id,
      name: "verify:mcp (throwaway)",
      prefix,
      keyHash: hash,
      scopes: SCOPE_PRESETS.course_author.scopes,
      rateLimitPerMin: 1000,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  const cleanup: Array<() => Promise<unknown>> = [];

  try {
    console.log("auth");
    const noKey = await rpc(host, null, "initialize");
    check(noKey.status === 401, "401 without a key", noKey.status);
    const badKey = await rpc(host, "plms_live_zzzzzzzz_" + "x".repeat(43), "initialize");
    check(badKey.status === 401, "401 with an unknown key", badKey.status);
    if (other) {
      const wrong = await rpc(`${other.slug}.localhost:${port}`, key, "initialize");
      check(wrong.status === 403, "403 on another academy's host", wrong.status);
    }
    const get = await httpCall("GET", "/api/mcp", host, { authorization: `Bearer ${key}` });
    check(get.status === 405, "GET is 405 (stateless)", get.status);

    console.log("handshake");
    const init = await rpc(host, key, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "verify-mcp", version: "1.0.0" },
    });
    const info = init.result?.serverInfo as { name?: string } | undefined;
    check(init.status === 200 && info?.name === `prisma-lms-${tenant.slug}`, "initialize names the academy", init.result ?? init.error);
    check(typeof init.result?.instructions === "string", "server instructions present");

    const list = await rpc(host, key, "tools/list");
    const tools = (list.result?.tools as Array<{ name: string }> | undefined) ?? [];
    const names = new Set(tools.map((t) => t.name));
    check(names.has("create_course") && names.has("create_media_upload") && names.has("wait_for_media"), `tools/list (${tools.length} tools)`);
    check(!names.has("create_learner"), "learner tools hidden from a course-author key");
    const denied = await tool(host, key, "create_learner", { email: "x@example.com" });
    check(!denied.ok && /unknown_tool|insufficient_scope/.test(denied.error), "out-of-scope tool refused", denied);

    const resources = await rpc(host, key, "resources/list");
    check(((resources.result?.resources as unknown[]) ?? []).length >= 3, "resources/list");
    const guide = await tool<string>(host, key, "get_authoring_guide");
    check(guide.ok, "get_authoring_guide");

    console.log("authoring");
    const courseSlug = `verify-mcp-${Date.now().toString(36)}`;
    const course = await tool<{ id: string; status: string }>(host, key, "create_course", {
      title: "verify:mcp throwaway",
      slug: courseSlug,
      description: "Created by scripts/verify-mcp.ts; deleted at the end.",
    });
    check(course.ok && course.data.status === "DRAFT", "create_course", course);
    if (!course.ok) return;
    const courseId = course.data.id;
    cleanup.push(() => rawPrisma.course.deleteMany({ where: { id: courseId } }));

    const notReady = await tool(host, key, "publish_course", { id: courseId });
    check(!notReady.ok && notReady.error.startsWith("not_ready"), "publish refused while empty", notReady);

    const mod = await tool<{ id: string }>(host, key, "create_module", { id: courseId, title: "Module 1" });
    check(mod.ok, "create_module", mod);
    const html =
      '<div class="lesson-objectives"><h2>Objectives</h2><ul><li>Explain what MCP is</li></ul></div>' +
      "<h2>What is MCP?</h2><p>The Model Context Protocol connects AI hosts to tools and data over JSON-RPC.</p>" +
      '<script>alert(1)</script><p onclick="x()">Servers expose tools, resources and prompts.</p>';
    const lesson = await tool<{ id: string; content: { html?: string } }>(host, key, "create_lesson", {
      id: courseId,
      title: "What is MCP?",
      moduleId: mod.ok ? mod.data.id : null,
      contentType: "HTML",
      content: { html },
      durationMin: 5,
    });
    check(lesson.ok, "create_lesson (HTML)", lesson);
    if (lesson.ok) {
      const stored = lesson.data.content.html ?? "";
      check(!/<script|onclick/i.test(stored), "lesson HTML sanitized on save", stored.slice(0, 200));
      check(/<h2 id="/.test(stored), "headings got anchor ids");
    }

    const bank = await tool<{ id: string }>(host, key, "create_question_bank", { name: "verify:mcp bank" });
    check(bank.ok, "create_question_bank", bank);
    if (!bank.ok || !lesson.ok) return;
    cleanup.push(() => rawPrisma.questionBank.deleteMany({ where: { id: bank.data.id } }));
    const q = await tool<{ id: string; source: unknown }>(host, key, "create_question", {
      id: bank.data.id,
      type: "SINGLE_CHOICE",
      prompt: "What does MCP stand for?",
      options: ["Model Context Protocol", "Machine Control Program", "Multi Channel Proxy"],
      answer: [0],
      explanation: "MCP is the Model Context Protocol.",
      source: { lessonId: lesson.data.id },
    });
    check(q.ok && q.data.source !== null, "create_question with a source lesson", q);
    const quiz = await tool<{ id: string }>(host, key, "create_quiz", { title: "Module 1 check", passingScore: 70 });
    check(quiz.ok, "create_quiz", quiz);
    if (!quiz.ok || !q.ok) return;
    cleanup.push(() => rawPrisma.quiz.deleteMany({ where: { id: quiz.data.id } }));
    const set = await tool<{ questions?: unknown[] }>(host, key, "set_quiz_questions", { id: quiz.data.id, questions: [{ questionId: q.data.id }] });
    check(set.ok && set.data.questions?.length === 1, "set_quiz_questions", set);
    const quizLesson = await tool(host, key, "create_lesson", {
      id: courseId,
      title: "Module 1 check",
      moduleId: mod.ok ? mod.data.id : null,
      contentType: "QUIZ",
      content: { quizId: quiz.data.id },
    });
    check(quizLesson.ok, "create_lesson (QUIZ)", quizLesson);

    if (videoPath) {
      console.log("video");
      const bytes = readFileSync(videoPath);
      const up = await tool<{ id: string; totalParts: number; partSizeBytes: number; parts: Array<{ partNumber: number; url: string }> }>(
        host,
        key,
        "create_media_upload",
        { filename: basename(videoPath), contentType: "video/mp4", totalBytes: statSync(videoPath).size, title: "verify:mcp clip" }
      );
      check(up.ok, "create_media_upload", up);
      if (up.ok) {
        for (const p of up.data.parts) {
          const chunk = bytes.subarray((p.partNumber - 1) * up.data.partSizeBytes, p.partNumber * up.data.partSizeBytes);
          const put = await fetch(p.url, { method: "PUT", body: chunk });
          check(put.ok, `PUT part ${p.partNumber}`, put.status);
        }
        const done = await tool<{ id: string; processingStatus: string }>(host, key, "complete_media_upload", { id: up.data.id, title: "verify:mcp clip" });
        check(done.ok, "complete_media_upload (no ETags reported)", done);
        if (done.ok) {
          cleanup.push(() => rawPrisma.libraryItem.deleteMany({ where: { id: done.data.id } }));
          let status = done.data.processingStatus;
          for (let i = 0; i < 6 && status !== "READY" && status !== "FAILED" && status !== "NONE"; i++) {
            const w = await tool<{ processingStatus: string; processingError: string | null }>(host, key, "wait_for_media", { id: done.data.id });
            status = w.ok ? w.data.processingStatus : "ERROR";
          }
          check(status === "READY", `wait_for_media → ${status}`, status === "QUEUED" ? "is the media worker running?" : undefined);
          const vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello from verify:mcp\n";
          const track = await tool(host, key, "add_caption_track", { id: done.data.id, content: vtt, lang: "en", label: "English" });
          check(track.ok, "add_caption_track", track);
          const fileLesson = await tool(host, key, "create_lesson", {
            id: courseId,
            title: "Watch: MCP in 2 seconds",
            moduleId: mod.ok ? mod.data.id : null,
            contentType: "FILE",
            libraryItemId: done.data.id,
          });
          check(fileLesson.ok, "create_lesson (FILE video)", fileLesson);
        }
      }
    }

    console.log("publish");
    const ready = await tool<{ ready: boolean; issues: unknown[] }>(host, key, "check_course_readiness", { id: courseId });
    check(ready.ok && ready.data.ready, "check_course_readiness", ready);
    const pub = await tool<{ status: string }>(host, key, "publish_course", { id: courseId });
    check(pub.ok && pub.data.status === "PUBLISHED", "publish_course", pub);
    const full = await tool<{ lessons: unknown[]; modules: unknown[] }>(host, key, "get_course_full", { id: courseId });
    check(full.ok && full.data.lessons.length >= 2, "get_course_full", full.ok ? { lessons: full.data.lessons.length } : full);

    const logged = await rawPrisma.apiRequestLog.count({ where: { apiKeyId: apiKey.id, transport: "mcp" } });
    check(logged > 0, `tool calls logged with transport=mcp (${logged})`);
  } finally {
    for (const fn of cleanup.reverse()) await fn().catch((err) => console.log("  cleanup:", String(err)));
    await rawPrisma.apiKey.deleteMany({ where: { id: apiKey.id } });
  }
  console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed");
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(async () => {
    await rawPrisma.$disconnect();
    process.exit(failures ? 1 : 0);
  });
