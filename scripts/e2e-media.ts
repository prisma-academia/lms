#!/usr/bin/env tsx
/**
 * End-to-end check of the media pipeline against a running stack:
 * local S3 + media-worker (docker-compose.media.yml) + `npm run dev`.
 *
 *   npx tsx scripts/e2e-media.ts [baseUrl=http://127.0.0.1:3010]
 *
 * For each sample in services/media-worker/dev/samples: put it in storage as a
 * library item, queue it, wait for the worker, then play it the way a browser
 * would — master playlist through the stream route, a variant, the init
 * section and a segment through their signed URLs — and confirm the raw
 * objects are NOT anonymously readable. Throwaway rows and objects are removed.
 * Refuses to run against a non-local S3 endpoint.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const BASE = process.argv[2] ?? "http://127.0.0.1:3010";
const SAMPLES = "services/media-worker/dev/samples";
const CASES: { file: string; contentType: string; kind: "VIDEO" | "AUDIO"; expect: "READY" | "FAILED"; rungs?: string[] }[] = [
  { file: "a.mp4", contentType: "video/mp4", kind: "VIDEO", expect: "READY", rungs: ["720p", "480p", "360p"] },
  { file: "b.mov", contentType: "video/quicktime", kind: "VIDEO", expect: "READY", rungs: ["720p", "480p", "360p"] },
  { file: "c.mkv", contentType: "video/x-matroska", kind: "VIDEO", expect: "READY", rungs: ["360p"] },
  { file: "d.mp3", contentType: "audio/mpeg", kind: "AUDIO", expect: "READY" },
  { file: "e.mp4", contentType: "video/mp4", kind: "VIDEO", expect: "FAILED" },
];

let failed = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || !detail ? "" : `\n      ${detail}`}`);
}

async function main() {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)/.test(process.env.S3_ENDPOINT ?? "")) {
    throw new Error("S3_ENDPOINT must be the local store (docker-compose.media.yml).");
  }
  const { rawPrisma } = await import("../lib/db/raw-client");
  const { runWithContext } = await import("../lib/db/tenant-context");
  const { enqueueMediaJob, outputPrefixFor } = await import("../lib/media/jobs");
  const { putObjectBuffer, deletePrefix, deleteObject, publicUrlForKey } = await import("../lib/storage/s3");
  const { signPlaybackToken } = await import("../lib/media/playback-token");

  const tenant = await rawPrisma.tenant.findFirst({ select: { id: true, storageUsedBytes: true } });
  if (!tenant) throw new Error("No tenant in the database.");
  const usedBefore = tenant.storageUsedBytes;
  const created: { id: string; key: string }[] = [];

  try {
    const items = [];
    for (const c of CASES) {
      const body = readFileSync(`${SAMPLES}/${c.file}`);
      const key = `tenants/${tenant.id}/library/e2e-${randomBytes(6).toString("hex")}.${c.file.split(".").pop()}`;
      await putObjectBuffer({ key, body, contentType: c.contentType });
      const item = await rawPrisma.libraryItem.create({
        data: { tenantId: tenant.id, name: `e2e ${c.file}`, key, contentType: c.contentType, mediaKind: c.kind, sizeBytes: BigInt(body.length) },
      });
      created.push({ id: item.id, key });
      await runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, () => enqueueMediaJob(item));
      items.push({ c, item });
    }
    console.log(`Queued ${items.length} items; waiting for the worker…`);

    const deadline = Date.now() + 8 * 60_000;
    let pending = items.map((i) => i.item.id);
    let lastProgress = "";
    while (pending.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      const rows = await rawPrisma.libraryItem.findMany({
        where: { id: { in: pending } },
        select: { id: true, processingStatus: true, processingProgress: true },
      });
      const p = rows.map((r) => `${r.processingStatus}${r.processingProgress != null ? ` ${r.processingProgress}%` : ""}`).join(", ");
      if (p !== lastProgress) console.log(`  … ${p}`);
      lastProgress = p;
      pending = rows.filter((r) => r.processingStatus === "QUEUED" || r.processingStatus === "PROCESSING").map((r) => r.id);
    }
    check("every item finished within the deadline", pending.length === 0);

    for (const { c, item } of items) {
      const row = await rawPrisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } });
      check(`${c.file}: ends ${c.expect}`, row.processingStatus === c.expect, `status ${row.processingStatus}: ${row.processingError ?? ""}`);
      if (c.expect === "FAILED") {
        check(`${c.file}: a readable reason for staff`, !!row.processingError && !/moov|ffmpeg|stderr/i.test(row.processingError), row.processingError ?? "");
        continue;
      }
      check(`${c.file}: duration recorded`, (row.durationSeconds ?? 0) > 0, String(row.durationSeconds));
      if (c.kind === "AUDIO") {
        check(`${c.file}: waveform peaks stored`, Array.isArray(row.peaksJson) && (row.peaksJson as unknown[]).length > 100);
        continue;
      }
      const prefix = outputPrefixFor(tenant.id, item.id);
      check(`${c.file}: poster + master inside the item's folder`, !!row.posterKey?.startsWith(prefix) && !!row.hlsMasterKey?.startsWith(prefix));
      const rungs = (row.renditionsJson as { name: string }[] | null)?.map((r) => r.name) ?? [];
      check(`${c.file}: ladder ${c.rungs?.join("/")}`, JSON.stringify(rungs) === JSON.stringify(c.rungs), JSON.stringify(rungs));
      check(`${c.file}: derived bytes counted`, row.derivedBytes > BigInt(0));

      // Play it like a browser.
      const token = signPlaybackToken(tenant.id, item.id, 600);
      const master = await fetch(`${BASE}/api/media/stream/${token}/master.m3u8`);
      const masterText = await master.text();
      check(`${c.file}: master served as HLS`, master.ok && /mpegurl/.test(master.headers.get("content-type") ?? ""), `${master.status} ${masterText.slice(0, 120)}`);
      const variantPath = masterText.split("\n").find((l) => l.startsWith("/api/media/stream/"));
      check(`${c.file}: variants point back at the stream route`, !!variantPath);
      if (!variantPath) continue;
      const variant = await fetch(`${BASE}${variantPath}`);
      const variantText = await variant.text();
      const init = variantText.match(/#EXT-X-MAP:URI="([^"]+)"/)?.[1];
      const seg = variantText.split("\n").find((l) => l.startsWith("http"));
      check(`${c.file}: variant has signed init + segments`, variant.ok && !!init?.includes("X-Amz-Signature") && !!seg?.includes("X-Amz-Signature"));
      if (seg) {
        const s = await fetch(seg, { headers: { Range: "bytes=0-1023", Origin: "http://demo.localhost:3010" } });
        check(`${c.file}: a signed segment downloads (ranged)`, s.status === 206 || s.status === 200, String(s.status));
        const anon = await fetch(publicUrlForKey(new URL(seg).pathname.replace(/^\/lms\//, "")));
        check(`${c.file}: the same segment is NOT anonymously readable`, anon.status === 403 || anon.status === 401, String(anon.status));
      }
      const forged = await fetch(`${BASE}/api/media/stream/${token.slice(0, -3)}abc/master.m3u8`);
      check(`${c.file}: a tampered token is refused`, forged.status === 403, String(forged.status));
    }

    const quota = await rawPrisma.tenant.findUniqueOrThrow({ where: { id: tenant.id }, select: { storageUsedBytes: true } });
    check("quota grew by the worker's derived bytes", quota.storageUsedBytes > usedBefore);
  } finally {
    for (const c of created) {
      await deletePrefix(outputPrefixFor(tenant.id, c.id)).catch(() => {});
      await deleteObject(c.key).catch(() => {});
      await rawPrisma.libraryItem.delete({ where: { id: c.id } }).catch(() => {});
    }
    await rawPrisma.tenant.update({ where: { id: tenant.id }, data: { storageUsedBytes: usedBefore } });
    await rawPrisma.$disconnect();
  }

  if (failed) {
    console.error(`\n${failed} end-to-end check(s) failed.`);
    process.exit(1);
  }
  console.log("\nMedia pipeline end-to-end: all checks passed (throwaway items removed).");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
