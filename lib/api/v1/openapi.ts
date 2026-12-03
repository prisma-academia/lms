import { z } from "zod";
import { NAMED_SCHEMAS, OPERATIONS, type Operation } from "./operations";
import { API_SCOPES } from "./scopes";
import { WEBHOOK_EVENTS } from "@/lib/integrations/webhook-catalogue";

/**
 * The /api/v1 OpenAPI 3.1 document, generated from the zod schemas the
 * handlers validate with (zod 4's `z.toJSONSchema`, no extra package). Adding
 * an endpoint means adding a line to OPERATIONS; the in-app reference, the
 * code samples and the "Try it" console all read from the result. The
 * operations themselves live in ./operations.ts, which the MCP server shares.
 */

const NAMED = NAMED_SCHEMAS;

type Json = Record<string, unknown>;

function schemaOf(s: z.ZodType, io: "input" | "output"): Json {
  const out = z.toJSONSchema(s, { io, unrepresentable: "any" }) as Json;
  delete out.$schema;
  return out;
}

function refOrInline(s: z.ZodType): Json {
  const named = NAMED.find(([, schema]) => schema === s);
  if (named) return { $ref: `#/components/schemas/${named[0]}` };
  if (s instanceof z.ZodArray) {
    const inner = NAMED.find(([, schema]) => schema === s.element);
    if (inner) return { type: "array", items: { $ref: `#/components/schemas/${inner[0]}` } };
  }
  return schemaOf(s, "output");
}

function isOptional(s: z.ZodType): boolean {
  return s.safeParse(undefined).success;
}

export type { Operation };

export type OpenApiDoc = Json & {
  paths: Record<string, Record<string, Json>>;
};

export function buildOpenApi(serverUrl: string): OpenApiDoc {
  const paths: Record<string, Record<string, Json>> = {};
  for (const op of OPERATIONS) {
    const pathParams = [...op.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const parameters: Json[] = pathParams.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
    if (op.query) {
      for (const [name, s] of Object.entries(op.query.shape)) {
        const js = schemaOf(s as z.ZodType, "input");
        parameters.push({ name, in: "query", required: !isOptional(s as z.ZodType), schema: js, ...(js.description ? { description: js.description } : {}) });
      }
    }
    const data = op.list ? { type: "array", items: refOrInline(op.response) } : refOrInline(op.response);
    const status = String(op.status ?? 200);
    const operation: Json = {
      operationId: `${op.method}${op.path.replace(/\{(\w+)\}/g, "By_$1").replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
      tags: [op.tag],
      summary: op.summary,
      ...(op.description ? { description: op.description } : {}),
      "x-scope": op.scope,
      "x-mcp-tool": op.name,
      security: [{ bearerAuth: [] }],
      ...(parameters.length ? { parameters } : {}),
      ...(op.body
        ? { requestBody: { required: true, content: { "application/json": { schema: schemaOf(op.body, "input") } } } }
        : {}),
      responses: {
        [status]: {
          description: "OK",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  data: data,
                  error: { type: "null" },
                  ...(op.list ? { meta: { $ref: "#/components/schemas/PageMeta" } } : {}),
                },
                required: ["data", "error"],
              },
            },
          },
        },
        "4XX": { $ref: "#/components/responses/Error" },
      },
    };
    (paths[op.path] ??= {})[op.method] = operation;
  }

  const schemas: Record<string, Json> = Object.fromEntries(NAMED.map(([name, s]) => [name, schemaOf(s, "output")]));
  schemas.PageMeta = {
    type: "object",
    properties: { nextCursor: { type: ["string", "null"] }, hasMore: { type: "boolean" }, limit: { type: "integer" } },
    required: ["nextCursor", "hasMore", "limit"],
  };
  schemas.Error = {
    type: "object",
    properties: {
      data: { type: "null" },
      error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] },
    },
    required: ["data", "error"],
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Prisma LMS Developer API",
      version: "1.0.0",
      description:
        "Every request needs `Authorization: Bearer plms_live_…`. Responses use the `{ data, error, meta }` envelope. " +
        "Lists take `limit` (≤100), `cursor` (the previous `meta.nextCursor`), `updated_since` and `order`. " +
        "POST/PATCH/PUT accept an `Idempotency-Key` header (kept 24 h). Every response carries `X-Request-Id` and `X-RateLimit-*` headers.",
    },
    servers: [{ url: serverUrl }],
    tags: [...new Set(OPERATIONS.map((o) => o.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "A Developer API key: plms_live_<prefix>_<secret>." } },
      schemas,
      responses: {
        Error: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    },
    "x-scopes": API_SCOPES,
    "x-webhook-events": WEBHOOK_EVENTS,
  };
}
