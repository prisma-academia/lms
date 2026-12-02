/**
 * Production setup for the media pipeline on Dokploy (docs/media-pipeline.md).
 *
 *   node scripts/provision-media-worker.mjs            dry run: read prod, print the plan, change nothing
 *   node scripts/provision-media-worker.mjs --apply    do it
 *
 * What --apply does (each step is idempotent; re-running is safe):
 *  1. Ensures a shared MEDIA_WORKER_TOKEN: reuses the web app's if set, else
 *     generates one and adds it to the web app's environment. That edit takes
 *     effect on the web app's next deploy (`npm run deploy`).
 *  2. Creates the Dokploy application "media-worker" in project lms /
 *     production (or finds it), builds from a dropped zip with ./Dockerfile.
 *  3. Sets its environment: APP_URL (the web app over dokploy-network), the
 *     token, and the S3 settings copied from the web app — never printed.
 *  4. Caps it at 3 CPUs / 3 GB with FFMPEG_THREADS=3 and one job at a time.
 *     The host (8 CPUs, 25 GB) is shared by ~30 services including the LMS
 *     itself; an uncapped ffmpeg would take every core during an encode.
 *  5. Adds the storage housekeeping schedules to the web app.
 * Then deploy the worker with `npm run deploy -- --worker` after putting the
 * printed application id in .env as DOKPLOY_MEDIA_WORKER_APP_ID.
 *
 * Reads DOKPLOY_URL, DOKPLOY_API_KEY and DOKPLOY_APP_ID from .env.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";

const apply = process.argv.includes("--apply");
const { DOKPLOY_URL, DOKPLOY_API_KEY, DOKPLOY_APP_ID } = process.env;
if (!DOKPLOY_URL || !DOKPLOY_API_KEY || !DOKPLOY_APP_ID) {
  console.error("Set DOKPLOY_URL, DOKPLOY_API_KEY and DOKPLOY_APP_ID in .env first.");
  process.exit(1);
}
const base = `${DOKPLOY_URL.replace(/\/$/, "")}/api`;

const WORKER_NAME = "media-worker";
const LIMITS = { cpuLimit: "3000000000", memoryLimit: "3221225472", cpuReservation: "250000000", memoryReservation: "268435456" };
const WORKER_TUNING = { WORKER_CONCURRENCY: "1", FFMPEG_THREADS: "3", POLL_MS: "5000", WORK_DIR: "/tmp/media" };
const SCHEDULES = [
  { name: "Reconcile storage", cronExpression: "17 * * * *", command: "npm run jobs:reconcile-storage" },
  { name: "Prune upload sessions", cronExpression: "40 3 * * *", command: "npm run jobs:prune-uploads" },
];

async function get(path, params) {
  const res = await fetch(`${base}/${path}?${new URLSearchParams(params)}`, { headers: { "x-api-key": DOKPLOY_API_KEY } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}
async function post(path, body) {
  if (!apply) return null;
  const res = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: { "x-api-key": DOKPLOY_API_KEY, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function parseEnv(text) {
  const out = new Map();
  for (const line of (text ?? "").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out.set(m[1], m[2]);
  }
  return out;
}
const serialize = (map) => [...map].map(([k, v]) => `${k}=${v}`).join("\n");
const say = (msg) => console.log(`${apply ? "" : "[dry] "}${msg}`);

async function main() {
  const web = await get("application.one", { applicationId: DOKPLOY_APP_ID });
  const webEnv = parseEnv(web.env);
  const environmentId = web.environmentId;
  console.log(`Web app: ${web.name} (${web.appName}), environment ${environmentId}`);

  for (const k of ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) {
    if (!webEnv.get(k)) throw new Error(`The web app has no ${k}; set up storage first.`);
  }

  // 1. Shared token.
  let token = webEnv.get("MEDIA_WORKER_TOKEN");
  if (token) {
    console.log("MEDIA_WORKER_TOKEN: already set on the web app (reused).");
  } else {
    token = randomBytes(32).toString("base64url");
    webEnv.set("MEDIA_WORKER_TOKEN", token);
    say("MEDIA_WORKER_TOKEN: generated; adding it to the web app's environment (live after its next deploy).");
    await post("application.saveEnvironment", {
      applicationId: web.applicationId,
      env: serialize(webEnv),
      buildArgs: web.buildArgs ?? "",
      buildSecrets: web.buildSecrets ?? "",
      createEnvFile: web.createEnvFile ?? true,
    });
  }

  // 2. The worker application.
  const project = await get("project.one", { projectId: web.environment?.projectId ?? web.project?.projectId ?? "3q0Bbw1_ZOJBoXAikjafU" });
  const env = (project.environments ?? []).find((e) => e.environmentId === environmentId);
  let worker = (env?.applications ?? []).find((a) => a.name === WORKER_NAME);
  if (worker) {
    console.log(`Worker app exists: ${worker.applicationId} (${worker.appName}).`);
  } else {
    say(`Creating application "${WORKER_NAME}" in ${project.name} / ${env?.name ?? environmentId}.`);
    worker = await post("application.create", {
      name: WORKER_NAME,
      appName: "lms-media-worker",
      description: "Transcodes library video to HLS and probes audio (services/media-worker).",
      environmentId,
    });
  }
  const workerId = worker?.applicationId ?? "<new-app-id>";

  say("Build: drop zip, dockerfile ./Dockerfile, context ., no stage.");
  await post("application.saveBuildType", {
    applicationId: workerId,
    buildType: "dockerfile",
    dockerfile: "Dockerfile",
    dockerContextPath: ".",
    dockerBuildStage: "",
    herokuVersion: null,
    railpackVersion: null,
  });

  // 3. Environment (values copied server-side; only names are printed).
  const workerEnv = new Map([
    ["APP_URL", `http://${web.appName}:3000`],
    ["MEDIA_WORKER_TOKEN", token],
    ["S3_ENDPOINT", webEnv.get("S3_ENDPOINT")],
    ["S3_REGION", webEnv.get("S3_REGION") ?? "us-east-1"],
    ["S3_BUCKET", webEnv.get("S3_BUCKET")],
    ["S3_ACCESS_KEY_ID", webEnv.get("S3_ACCESS_KEY_ID")],
    ["S3_SECRET_ACCESS_KEY", webEnv.get("S3_SECRET_ACCESS_KEY")],
    ["S3_FORCE_PATH_STYLE", webEnv.get("S3_FORCE_PATH_STYLE") ?? "true"],
    ...Object.entries(WORKER_TUNING),
  ]);
  say(`Worker env: ${[...workerEnv.keys()].join(", ")} (APP_URL=${workerEnv.get("APP_URL")}, S3_ENDPOINT=${workerEnv.get("S3_ENDPOINT")}).`);
  await post("application.saveEnvironment", {
    applicationId: workerId,
    env: serialize(workerEnv),
    buildArgs: "",
    buildSecrets: "",
    createEnvFile: false,
  });

  // 4. Limits.
  say(`Limits: 3 CPUs, 3 GB (reserve 0.25 CPU / 256 MB), 1 replica.`);
  await post("application.update", { applicationId: workerId, ...LIMITS, replicas: 1 });

  // 5. Housekeeping schedules on the web app.
  const existing = await get("schedule.list", { id: web.applicationId, scheduleType: "application" });
  for (const s of SCHEDULES) {
    if (existing.some((e) => e.command === s.command)) {
      console.log(`Schedule exists: ${s.name}.`);
      continue;
    }
    say(`Schedule: ${s.name} (${s.cronExpression}) → ${s.command}`);
    await post("schedule.create", {
      ...s,
      applicationId: web.applicationId,
      appName: web.appName,
      scheduleType: "application",
      shellType: "sh",
      enabled: true,
    });
  }

  console.log(
    apply
      ? `\nDone. Put DOKPLOY_MEDIA_WORKER_APP_ID=${workerId} in .env, deploy the web app (npm run deploy), then the worker (npm run deploy -- --worker).`
      : "\nDry run only. Re-run with --apply to make these changes."
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
