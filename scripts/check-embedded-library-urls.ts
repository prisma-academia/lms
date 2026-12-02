#!/usr/bin/env tsx
/**
 * Read-only: count stored content that embeds a plain URL to a library or
 * resources object. Those break once the bucket stops serving library/*
 * anonymously (scripts/storage-policy.ts), so this must report zero first.
 *
 *   npx tsx scripts/check-embedded-library-urls.ts
 */
import "dotenv/config";

async function main() {
  const { rawPrisma } = await import("../lib/db/raw-client");
  const pattern = "%/tenants/%/(library|resources)/%";
  const like = (col: string, table: string) =>
    rawPrisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*)::bigint AS n FROM "${table}" WHERE ${col}::text SIMILAR TO $1`,
      pattern
    );
  const checks: [string, string, string][] = [
    ["Lesson.contentJson", "contentJson", "Lesson"],
    ["SitePage.htmlSource", "htmlSource", "SitePage"],
    ["Course.description", "description", "Course"],
    ["Message.body", "body", "Message"],
    ["Question.prompt", "prompt", "Question"],
  ];
  let total = 0;
  for (const [label, col, table] of checks) {
    try {
      const [{ n }] = await like(`"${col}"`, table);
      total += Number(n);
      console.log(`${label}: ${n}`);
    } catch (e) {
      console.log(`${label}: skipped (${(e as Error).message.split("\n")[0].slice(0, 80)})`);
    }
  }
  console.log(total === 0 ? "\nNo embedded library URLs: safe to make library/ private." : `\n${total} row(s) embed library URLs: review before the lock-down.`);
  await rawPrisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
