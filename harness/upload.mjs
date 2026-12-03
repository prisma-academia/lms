#!/usr/bin/env node
/**
 * Upload a video (or audio) file to a Prisma LMS academy's media library through
 * the Developer API, wait for HLS processing, and attach captions.
 *
 *   PRISMA_LMS_KEY=plms_live_… node harness/upload.mjs \
 *     --base https://<academy>.prismalms.com \
 *     --file harness/video-studio/out/mcp-architecture.mp4 \
 *     --title "MCP architecture in 3 minutes" \
 *     [--vtt harness/video-studio/out/mcp-architecture.vtt] [--lang en] [--label English] \
 *     [--folder <folderId>] [--no-wait]
 *
 * Prints one JSON line: { libraryItemId, processingStatus, durationSeconds, trackId }.
 * No dependencies (Node 18+). The key is read from the environment only.
 */
import { readFileSync, statSync, existsSync } from "node:fs";
import { basename, extname } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

const base = (opt("base") || process.env.PRISMA_LMS_URL || "").replace(/\/+$/, "");
const key = process.env.PRISMA_LMS_KEY;
const file = opt("file");
if (!base || !key || !file) {
  console.error("usage: PRISMA_LMS_KEY=… node harness/upload.mjs --base https://<academy>.prismalms.com --file <path> --title <title> [--vtt <path>]");
  process.exit(2);
}
const TYPES = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav" };
const contentType = opt("type") || TYPES[extname(file).toLowerCase()];
if (!contentType) throw new Error(`Unknown file type for ${file}; pass --type`);
const title = opt("title") || basename(file, extname(file));
const vttPath = opt("vtt") || (existsSync(file.replace(/\.[^.]+$/, ".vtt")) ? file.replace(/\.[^.]+$/, ".vtt") : null);

async function api(method, path, body) {
  // Network blips (resets, timeouts) are retried; reads are always safe to
  // repeat, and the only writes here are idempotent per upload session.
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "prisma-lms-harness/1.0" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      break;
    } catch (err) {
      if (attempt >= 5) throw err;
      log(`network error on ${method} ${path} (${err.cause?.code ?? err.message}); retrying`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} → ${res.status} ${json.error?.code ?? ""}: ${json.error?.message ?? ""}`);
  return json.data;
}

const log = (...a) => console.error("[upload]", ...a);

async function main() {
  const totalBytes = statSync(file).size;
  const bytes = readFileSync(file);
  log(`${basename(file)} (${(totalBytes / 1024 / 1024).toFixed(1)} MB) → ${base}`);
  const session = await api("POST", "/library/uploads", {
    filename: basename(file),
    contentType,
    totalBytes,
    title,
    ...(opt("description") ? { description: opt("description") } : {}),
    ...(opt("folder") ? { folderId: opt("folder") } : {}),
  });
  const urls = new Map(session.parts.map((p) => [p.partNumber, p.url]));
  for (let n = 1; n <= session.totalParts; n++) {
    if (!urls.has(n)) {
      const want = Array.from({ length: Math.min(100, session.totalParts - n + 1) }, (_, i) => n + i);
      const more = await api("POST", `/library/uploads/${session.id}/parts`, { partNumbers: want });
      for (const p of more.parts) urls.set(p.partNumber, p.url);
    }
    const chunk = bytes.subarray((n - 1) * session.partSizeBytes, n * session.partSizeBytes);
    for (let attempt = 1; ; attempt++) {
      const put = await fetch(urls.get(n), { method: "PUT", body: chunk });
      if (put.ok) break;
      if (attempt >= 3) throw new Error(`PUT part ${n} failed: ${put.status} ${await put.text()}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
    log(`part ${n}/${session.totalParts}`);
  }
  let item = await api("POST", `/library/uploads/${session.id}/complete`, { title });
  log(`library item ${item.id}: ${item.processingStatus}`);

  if (!flag("no-wait")) {
    const deadline = Date.now() + 30 * 60_000;
    while (["QUEUED", "PROCESSING"].includes(item.processingStatus) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5000));
      item = await api("GET", `/library/items/${item.id}`);
      log(`${item.processingStatus}${item.processingProgress != null ? ` ${item.processingProgress}%` : ""}`);
    }
    if (item.processingStatus === "FAILED") throw new Error(`processing failed: ${item.processingError}`);
  }

  let trackId = null;
  if (vttPath && contentType.startsWith("video/")) {
    const track = await api("POST", `/library/items/${item.id}/tracks`, {
      content: readFileSync(vttPath, "utf8"),
      format: vttPath.toLowerCase().endsWith(".srt") ? "srt" : "vtt",
      lang: opt("lang", "en"),
      label: opt("label", "English"),
      kind: "CAPTIONS",
    });
    trackId = track.id;
    log(`captions ${basename(vttPath)} → ${track.id}`);
  }
  console.log(JSON.stringify({ libraryItemId: item.id, processingStatus: item.processingStatus, durationSeconds: item.durationSeconds, trackId }));
}

main().catch((err) => {
  console.error("[upload] error:", err.message);
  process.exit(1);
});
