#!/usr/bin/env tsx
/**
 * Read-only: probe REAL objects anonymously after a bucket-policy change.
 * Branding, site images and course thumbnails must still load (200); library
 * originals and HLS output must not (403). Keys are read from the database;
 * nothing is written.
 *
 *   npx tsx scripts/probe-public-objects.ts
 */
import "dotenv/config";

async function main() {
  const { rawPrisma } = await import("../lib/db/raw-client");
  const { publicUrlForKey } = await import("../lib/storage/s3");

  const course = await rawPrisma.course.findFirst({ where: { thumbnailKey: { not: null } }, select: { thumbnailKey: true } });
  const tenants = await rawPrisma.tenant.findMany({ select: { settingsJson: true }, take: 50 });
  const brandingKey = tenants
    .map((t) => JSON.stringify(t.settingsJson ?? {}).match(/tenants\/[^"]+\/branding\/[^"]+/)?.[0])
    .find(Boolean);
  const item = await rawPrisma.libraryItem.findFirst({ where: { mediaKind: "VIDEO" }, select: { key: true, posterKey: true, hlsMasterKey: true } });

  const probes: [string, string | null | undefined, number][] = [
    ["course thumbnail", course?.thumbnailKey, 200],
    ["academy branding", brandingKey, 200],
    ["library video original", item?.key, 403],
    ["library video poster", item?.posterKey, 403],
    ["library HLS master", item?.hlsMasterKey, 403],
  ];
  let bad = 0;
  for (const [label, key, want] of probes) {
    if (!key) {
      console.log(`  ?  ${label}: none in the database`);
      continue;
    }
    const res = await fetch(publicUrlForKey(key), { headers: { Range: "bytes=0-0" } });
    const got = res.status === 206 ? 200 : res.status;
    const ok = got === want;
    if (!ok) bad++;
    console.log(`  ${ok ? "ok" : "XX"} ${label}: ${res.status} (want ${want})`);
  }
  await rawPrisma.$disconnect();
  if (bad) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
