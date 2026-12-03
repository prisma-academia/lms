/**
 * npm run verify:api-ops — the Developer API operation registry is coherent.
 * No database or server needed.
 *
 *  - tool names are unique snake_case; method+path pairs are unique;
 *  - every operation resolves to a route module that exports its method;
 *  - every app/api/v1 route file is in the route map (and every map entry exists);
 *  - every route module's exported methods are documented as operations;
 *  - the OpenAPI document builds, and every MCP tool has an object input schema;
 *  - scope filtering: a read-only key sees no write tools, a course-author key sees the authoring tools.
 */
import "dotenv/config";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

let failures = 0;
function check(ok: boolean, label: string, detail?: unknown) {
  if (ok) console.log(`  ok    ${label}`);
  else {
    failures++;
    console.log(`  FAIL  ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...routeFiles(p));
    else if (name === "route.ts") out.push(p);
  }
  return out;
}

async function main() {
  const { OPERATIONS, loadHandler, routeKeyOf } = await import("../lib/api/v1/operations");
  const { ROUTE_MODULES } = await import("../lib/api/v1/route-modules");
  const { buildOpenApi } = await import("../lib/api/v1/openapi");
  const { toolsForScopes } = await import("../lib/mcp/server");
  const { SCOPE_PRESETS, ALL_API_SCOPES, isApiScope } = await import("../lib/api/v1/scopes");

  console.log(`registry: ${OPERATIONS.length} operations`);
  const names = new Set<string>();
  const routes = new Set<string>();
  for (const op of OPERATIONS) {
    if (names.has(op.name)) check(false, `duplicate tool name ${op.name}`);
    names.add(op.name);
    const key = `${op.method} ${op.path}`;
    if (routes.has(key)) check(false, `duplicate operation ${key}`);
    routes.add(key);
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(op.name)) check(false, `tool name is snake_case: ${op.name}`);
    if (op.scope !== null && !isApiScope(op.scope)) check(false, `known scope on ${op.name}`, op.scope);
  }
  check(names.size === OPERATIONS.length, "tool names unique");
  check(routes.size === OPERATIONS.length, "method+path unique");

  console.log("route modules");
  const base = join(process.cwd(), "app", "api", "v1");
  const files = routeFiles(base)
    .map((f) => relative(base, f).split(sep).join("/").replace(/\/?route\.ts$/, ""))
    .filter((k) => k !== "openapi.json");
  for (const k of files) check(k in ROUTE_MODULES, `route map has ${k || "(root)"}`);
  for (const k of Object.keys(ROUTE_MODULES)) check(files.includes(k), `route file exists for ${k}`);

  const documented = new Set(OPERATIONS.map((o) => `${o.method.toUpperCase()} ${routeKeyOf(o.path)}`));
  for (const [k, load] of Object.entries(ROUTE_MODULES)) {
    const mod = await load();
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      if (typeof mod[m] === "function") check(documented.has(`${m} ${k}`), `${m} /${k} is a documented operation`);
    }
  }
  for (const op of OPERATIONS) {
    try {
      await loadHandler(op);
    } catch (err) {
      check(false, `handler for ${op.name}`, String(err));
    }
  }
  check(true, "every operation resolves to a handler (failures listed above)");

  console.log("openapi + mcp");
  const doc = buildOpenApi("https://demo.example.com/api/v1");
  const pathCount = Object.values(doc.paths).reduce((n, p) => n + Object.keys(p).length, 0);
  check(pathCount === OPERATIONS.length, `openapi has ${pathCount} operations`);
  const full = toolsForScopes([...ALL_API_SCOPES]);
  check(full.length >= OPERATIONS.length, `full key sees ${full.length} tools`);
  for (const t of full) {
    if (t.inputSchema?.type !== "object") check(false, `object input schema for ${t.name}`);
  }
  const readonly = toolsForScopes(SCOPE_PRESETS.readonly.scopes);
  check(
    readonly.every((t) => t.annotations?.readOnlyHint !== false || t.name === "get_api_key_info"),
    `read-only key sees only read tools (${readonly.length})`,
    readonly.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name)
  );
  const author = new Set(toolsForScopes(SCOPE_PRESETS.course_author.scopes).map((t) => t.name));
  for (const t of ["create_course", "create_lesson", "create_media_upload", "complete_media_upload", "wait_for_media", "create_quiz", "set_quiz_questions", "publish_course", "get_authoring_guide"]) {
    check(author.has(t), `course-author key sees ${t}`);
  }
  check(!author.has("create_learner") && !author.has("list_payments"), "course-author key does not see learner or payment tools");

  console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
