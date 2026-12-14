import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { OPERATIONS, loadHandler, pathParamsOf, type Operation } from "@/lib/api/v1/operations";
import { questionTypeGuide } from "@/lib/api/v1/question-guide";
import type { ApiKeyRecord } from "@/lib/api/v1/pipeline";
import { logger } from "@/lib/logger";
import { authoringGuide, buildCoursePrompt, courseImportJsonSchema, SERVER_INSTRUCTIONS } from "./guide";

/**
 * The per-academy MCP server. Every Developer API operation is a tool; a tool
 * call is replayed through the REST handler itself (same auth, scopes, rate
 * limit, idempotency, audit and request log), so MCP can never do something
 * the API would refuse. Built fresh for each HTTP request (stateless).
 */

export const MCP_SERVER_VERSION = "1.0.0";
const WAIT_LIMIT_MS = 50_000;
const WAIT_STEP_MS = 4_000;

type Json = Record<string, unknown>;

// ─────────────────────────── tool definitions ───────────────────────────

type ToolPlan = {
  op: Operation;
  params: string[];
  queryKeys: string[];
  /** Body fields are top-level tool arguments (else nested under `body`). */
  flatBody: boolean;
  bodyKeys: string[];
  inputSchema: Tool["inputSchema"];
};

function jsonSchemaOf(s: z.ZodType): Json {
  const out = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Json;
  delete out.$schema;
  return out;
}

/**
 * "/analytics/courses/{id}" → "course id": named after the path segment the id
 * belongs to, not the tag (an Analytics tool's id is a course or a learner).
 */
function idLabel(path: string): string {
  const segs = path.split("/");
  const owner = segs[segs.indexOf("{id}") - 1] ?? "";
  if (owner === "staff") return "staff member id";
  const noun = owner.replace(/-/g, " ").replace(/zzes$/, "z").replace(/s$/, "");
  return `${noun || "resource"} id`;
}

function planFor(op: Operation): ToolPlan {
  const params = pathParamsOf(op.path);
  const shape: Record<string, z.ZodType> = {};
  for (const p of params) shape[p] = z.string().min(1).describe(`The ${p === "id" ? idLabel(op.path) : p}.`);
  const queryKeys = op.query ? Object.keys(op.query.shape) : [];
  if (op.query) Object.assign(shape, op.query.shape);

  let flatBody = false;
  let bodyKeys: string[] = [];
  if (op.body) {
    const body = op.body;
    if (body instanceof z.ZodObject) {
      bodyKeys = Object.keys(body.shape);
      flatBody = !bodyKeys.some((k) => k in shape);
    }
    if (flatBody) Object.assign(shape, (body as z.ZodObject).shape);
    else shape.body = body;
  }
  const schema = jsonSchemaOf(z.object(shape));
  return {
    op,
    params,
    queryKeys,
    flatBody,
    bodyKeys,
    inputSchema: { ...schema, type: "object" } as Tool["inputSchema"],
  };
}

let plans: Map<string, ToolPlan> | null = null;
function allPlans(): Map<string, ToolPlan> {
  if (!plans) plans = new Map(OPERATIONS.map((op) => [op.name, planFor(op)]));
  return plans;
}

function allowed(scopes: ReadonlySet<string>, scope: string | null): boolean {
  return scope === null || scopes.has(scope);
}

/** Tools that are not 1:1 REST operations. */
const EXTRA_TOOLS: Array<Tool & { scope: string | null }> = [
  {
    name: "get_authoring_guide",
    title: "Authoring guide",
    description: "How to write lessons (HTML block classes, rules), add videos and build quizzes on this platform. Read before authoring.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    scope: null,
  },
  {
    name: "wait_for_media",
    title: "Wait for media processing",
    description: "Wait (up to ~50 s per call) until a library item's processing is READY or FAILED, and return it. Call again while it is still QUEUED/PROCESSING.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Library item id." } }, required: ["id"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    scope: "library:read",
  },
];

function listTools(scopes: ReadonlySet<string>): Tool[] {
  const tools: Tool[] = [];
  for (const plan of allPlans().values()) {
    const { op } = plan;
    if (!allowed(scopes, op.scope)) continue;
    const readOnly = op.readOnly ?? op.method === "get";
    tools.push({
      name: op.name,
      title: op.summary,
      description: [op.summary + ".", op.description, `REST: ${op.method.toUpperCase()} /api/v1${op.path}.`].filter(Boolean).join(" "),
      inputSchema: plan.inputSchema,
      annotations: {
        title: op.summary,
        readOnlyHint: readOnly,
        destructiveHint: op.destructive ?? op.method === "delete",
        idempotentHint: readOnly || op.method === "put" || op.method === "delete",
        openWorldHint: false,
      },
    });
  }
  for (const t of EXTRA_TOOLS) {
    if (!allowed(scopes, t.scope)) continue;
    const { scope: _scope, ...tool } = t;
    void _scope;
    tools.push(tool);
  }
  return tools;
}

// ─────────────────────────── tool execution ───────────────────────────

/** Headers of the MCP request that the REST pipeline relies on. */
const FORWARDED_HEADERS = ["authorization", "host", "cf-connecting-ip", "x-forwarded-for", "x-real-ip", "x-forwarded-proto"];

function text(value: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }],
    ...(isError ? { isError: true } : {}),
  };
}

function asQueryValue(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

async function invokeOperation(origin: Request, plan: ToolPlan, args: Json): Promise<{ status: number; body: Json }> {
  const { op } = plan;
  const params: Record<string, string> = {};
  let path = op.path;
  for (const p of plan.params) {
    const v = args[p];
    if (typeof v !== "string" || !v) return { status: 400, body: { data: null, error: { code: "validation_error", message: `${p}: required` } } };
    params[p] = v;
    path = path.replace(`{${p}}`, encodeURIComponent(v));
  }
  const url = new URL(`/api/v1${path}`, origin.url);
  for (const k of plan.queryKeys) {
    const v = asQueryValue(args[k]);
    if (v !== null) url.searchParams.set(k, v);
  }
  let body: string | undefined;
  if (op.body) {
    if (plan.flatBody) {
      const obj: Json = {};
      for (const k of plan.bodyKeys) if (args[k] !== undefined) obj[k] = args[k];
      body = JSON.stringify(obj);
    } else {
      body = JSON.stringify(args.body ?? {});
    }
  }

  const headers = new Headers();
  for (const h of FORWARDED_HEADERS) {
    const v = origin.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set("user-agent", `${(origin.headers.get("user-agent") ?? "mcp-client").slice(0, 200)} (mcp)`);
  headers.set("x-api-transport", "mcp");
  headers.set("x-request-id", `mcp_${randomBytes(12).toString("base64url")}`);
  if (body !== undefined) headers.set("content-type", "application/json");

  const handler = await loadHandler(op);
  const res = await handler(new Request(url, { method: op.method.toUpperCase(), headers, body }), {
    params: Promise.resolve(params),
  });
  let parsed: Json;
  try {
    parsed = (await res.json()) as Json;
  } catch {
    parsed = { data: null, error: { code: "bad_response", message: `HTTP ${res.status}` } };
  }
  return { status: res.status, body: parsed };
}

function resultOf(r: { status: number; body: Json }): CallToolResult {
  const err = r.body.error as { code?: string; message?: string } | null | undefined;
  if (err || r.status >= 400) {
    return text(`${err?.code ?? `http_${r.status}`}: ${err?.message ?? "Request failed."}`, true);
  }
  const out: Json = { data: r.body.data };
  if (r.body.meta) out.meta = r.body.meta;
  return text(out);
}

async function waitForMedia(origin: Request, args: Json): Promise<CallToolResult> {
  const plan = allPlans().get("get_library_item");
  if (!plan) return text("get_library_item is unavailable.", true);
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    const r = await invokeOperation(origin, plan, { id: args.id });
    const data = r.body.data as { processingStatus?: string } | null;
    const done = !data || r.status >= 400 || data.processingStatus === "READY" || data.processingStatus === "FAILED" || data.processingStatus === "NONE";
    if (done || Date.now() + WAIT_STEP_MS > deadline) return resultOf(r);
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
}

// ─────────────────────────── server ───────────────────────────

const RESOURCES = [
  { uri: "lms://guide/authoring", name: "authoring-guide", title: "Authoring guide", description: "Lesson HTML blocks and rules, the video workflow, assessment rules.", mimeType: "text/markdown" },
  { uri: "lms://schema/course-import", name: "course-import-schema", title: "Course import document (JSON Schema)", description: "The body of import_course_content.", mimeType: "application/schema+json" },
  { uri: "lms://guide/question-types", name: "question-types", title: "Question types", description: "Options/answer shapes for every question type.", mimeType: "application/json" },
];

export function createMcpServer(origin: Request, key: ApiKeyRecord): Server {
  const scopes = new Set(key.scopes);
  const server = new Server(
    { name: `prisma-lms-${key.tenantSlug}`, title: `Prisma LMS — ${key.tenantSlug}`, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: SERVER_INSTRUCTIONS }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(scopes) }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Json;
    try {
      if (name === "get_authoring_guide") return text(authoringGuide());
      if (name === "wait_for_media") {
        if (!scopes.has("library:read")) return text('insufficient_scope: This API key lacks the "library:read" scope.', true);
        return await waitForMedia(origin, args);
      }
      const plan = allPlans().get(name);
      if (!plan) return text(`unknown_tool: No tool named ${name}.`, true);
      // The REST pipeline re-checks the scope; this only gives a clearer message.
      if (!allowed(scopes, plan.op.scope)) return text(`insufficient_scope: This API key lacks the "${plan.op.scope}" scope.`, true);
      return resultOf(await invokeOperation(origin, plan, args));
    } catch (err) {
      logger.error({ err, tool: name }, "mcp_tool_failed");
      return text("server_error: The tool failed on our side. Try again; if it keeps failing, report it.", true);
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: RESOURCES }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const uri = req.params.uri;
    if (uri === "lms://guide/authoring") return { contents: [{ uri, mimeType: "text/markdown", text: authoringGuide() }] };
    if (uri === "lms://schema/course-import") {
      return { contents: [{ uri, mimeType: "application/schema+json", text: JSON.stringify(courseImportJsonSchema()) }] };
    }
    if (uri === "lms://guide/question-types") {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(questionTypeGuide()) }] };
    }
    throw new Error(`Unknown resource ${uri}`);
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: "build_course",
        title: "Build a complete course",
        description: "Plan and build a publish-ready course with lessons, videos and quizzes.",
        arguments: [
          { name: "topic", description: "What the course teaches.", required: true },
          { name: "audience", description: "Who it is for.", required: false },
          { name: "modules", description: "Roughly how many modules.", required: false },
        ],
      },
    ],
  }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    if (req.params.name !== "build_course") throw new Error(`Unknown prompt ${req.params.name}`);
    const a = req.params.arguments ?? {};
    return {
      description: "Build a complete course",
      messages: [{ role: "user", content: { type: "text", text: buildCoursePrompt({ topic: a.topic ?? "", audience: a.audience, modules: a.modules }) } }],
    };
  });

  return server;
}

/** For verify scripts: the tool list a set of scopes would see. */
export function toolsForScopes(scopes: string[]): Tool[] {
  return listTools(new Set(scopes));
}
