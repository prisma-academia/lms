#!/usr/bin/env tsx
/**
 * Prepare the LOCAL S3 store from docker-compose.media.yml: create the bucket,
 * apply the same anonymous-read policy production uses (scripts/storage-policy.ts),
 * and allow browser CORS. Idempotent. Refuses anything but a localhost endpoint.
 *
 *   npx tsx scripts/dev-s3-init.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketPolicyCommand,
  PutBucketCorsCommand,
} from "@aws-sdk/client-s3";

const endpoint = process.env.S3_ENDPOINT ?? "";
const bucket = process.env.S3_BUCKET ?? "lms";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(endpoint)) {
  console.error(`Refusing: S3_ENDPOINT "${endpoint}" is not a local endpoint.`);
  process.exit(1);
}

const s3 = new S3Client({
  endpoint,
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
  },
});

async function main() {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`Bucket ${bucket} exists.`);
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    console.log(`Created bucket ${bucket}.`);
  }

  const policy = readFileSync("services/media-worker/dev/public-read-policy.json", "utf8").replaceAll(
    "arn:aws:s3:::lms/",
    `arn:aws:s3:::${bucket}/`
  );
  await s3.send(new PutBucketPolicyCommand({ Bucket: bucket, Policy: policy }));
  console.log("Applied the anonymous-read policy (branding, site, assets, course thumbnails).");

  try {
    await s3.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: ["*"],
              AllowedMethods: ["GET", "PUT", "HEAD"],
              AllowedHeaders: ["*"],
              ExposeHeaders: ["ETag", "Content-Length", "Content-Range"],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      })
    );
    console.log("Applied CORS (GET/PUT/HEAD, ETag exposed).");
  } catch (e) {
    console.log(`CORS not set by API (${(e as Error).name}); the store's default CORS applies.`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
