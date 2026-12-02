#!/usr/bin/env tsx
/**
 * The bucket's anonymous-read policy after the media lock-down.
 *
 *   npx tsx scripts/storage-policy.ts          print the policy JSON and the mc commands to apply it
 *   npx tsx scripts/storage-policy.ts --check  probe the live bucket anonymously and report
 *
 * Library and lesson media (tenants/* /library, the old /resources prefix, and
 * lesson files under /courses) are served ONLY through short-lived signed URLs
 * (lib/media/playback.ts). What must stay publicly readable is what pages embed
 * by plain URL: academy branding, website images, course thumbnails, and the
 * generic /assets prefix used by thumbnail uploads made without a course.
 *
 * Nothing here changes the bucket. Applying the policy is a deliberate step
 * (docs/media-pipeline.md, "Deploying").
 */
import "dotenv/config";
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";

const bucket = process.env.S3_BUCKET ?? "lms";

export const PUBLIC_PREFIXES = [
  "tenants/*/branding/*",
  "tenants/*/site/*",
  "tenants/*/assets/*",
  "tenants/*/courses/*/course_thumbnail-*",
];

function policy() {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { AWS: ["*"] },
        Action: ["s3:GetObject"],
        Resource: PUBLIC_PREFIXES.map((p) => `arn:aws:s3:::${bucket}/${p}`),
      },
    ],
  };
}

function publicUrl(key: string): string {
  const base = process.env.S3_PUBLIC_BASE_URL;
  if (base) return `${base.replace(/\/$/, "")}/${key}`;
  const endpoint = process.env.S3_ENDPOINT;
  if (endpoint) return `${endpoint.replace(/\/$/, "")}/${bucket}/${key}`;
  return `https://${bucket}.s3.${process.env.S3_REGION}.amazonaws.com/${key}`;
}

async function findKey(s3: S3Client, test: (k: string) => boolean): Promise<string | null> {
  let token: string | undefined;
  for (let page = 0; page < 20; page++) {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "tenants/", ContinuationToken: token }));
    const hit = (res.Contents ?? []).map((o) => o.Key ?? "").find(test);
    if (hit) return hit;
    if (!res.IsTruncated) break;
    token = res.NextContinuationToken;
  }
  return null;
}

async function check() {
  const s3 = new S3Client({
    region: process.env.S3_REGION ?? "us-east-1",
    ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true } : {}),
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
    },
  });

  const probes: { label: string; expect: number; key: string | null }[] = [
    { label: "library original", expect: 403, key: await findKey(s3, (k) => /\/library\/[0-9a-f]+\.[a-z0-9]+$/.test(k)) },
    { label: "HLS segment", expect: 403, key: await findKey(s3, (k) => k.includes("/hls/") && k.endsWith(".m4s")) },
    { label: "HLS playlist", expect: 403, key: await findKey(s3, (k) => k.endsWith("/hls/master.m3u8")) },
    { label: "course thumbnail", expect: 200, key: await findKey(s3, (k) => /\/courses\/[^/]+\/course_thumbnail-/.test(k)) },
    { label: "branding", expect: 200, key: await findKey(s3, (k) => k.includes("/branding/")) },
  ];

  let failed = 0;
  for (const p of probes) {
    if (!p.key) {
      console.log(`  ?  ${p.label}: no object found to probe`);
      continue;
    }
    const res = await fetch(publicUrl(p.key), { method: "GET", headers: { Range: "bytes=0-0" } });
    const status = res.status === 206 ? 200 : res.status;
    const okStatus = p.expect === 403 ? status === 403 || status === 401 : status === 200;
    if (!okStatus) failed++;
    console.log(`  ${okStatus ? "ok" : "XX"} ${p.label}: anonymous GET → ${res.status} (want ${p.expect})  ${p.key}`);
  }
  if (failed) {
    console.log(`\n${failed} probe(s) not as expected. Apply the policy printed without --check.`);
    process.exit(1);
  }
  console.log("\nBucket policy matches the lock-down.");
}

async function main() {
  if (process.argv.includes("--check")) return check();
  const json = JSON.stringify(policy(), null, 2);
  console.log("# Anonymous-read policy (everything else requires a signed URL):\n");
  console.log(json);
  console.log(`
# Apply with the MinIO client (the minio/minio image ships mc):
#   mc alias set lms <S3_ENDPOINT> <admin-access-key> <admin-secret>
#   cat > /tmp/lms-public.json   # paste the JSON above
#   mc anonymous set-json /tmp/lms-public.json lms/${bucket}
#   mc anonymous get-json lms/${bucket}
#
# Then verify:  npx tsx scripts/storage-policy.ts --check
#
# Deploy the app (signed playback) BEFORE applying this: the old build plays
# lesson files from public URLs and would break the moment they turn private.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
