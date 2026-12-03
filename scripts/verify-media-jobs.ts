/**
 * Media job queue invariants (lib/media/jobs.ts) against the real database.
 *
 * Creates one throwaway library item in the first tenant, drives a job through
 * claim / heartbeat / retry / lease loss / completion / cancellation /
 * exhaustion, and deletes everything it created (quota is restored). Then the
 * URL import path (INGEST_URL → VIDEO_HLS / AUDIO_PROBE), which is skipped with a
 * note (with every other database check) until the schema is pushed. The worker's SSRF guard and
 * the app's link checks are pure and always run first.
 *
 *   npm run verify:media-jobs
 */
import "dotenv/config";
process.env.MEDIA_WORKER_TOKEN ??= "verify-media-jobs-token-0123456789abcdef";
delete process.env.MEDIA_PROCESSING_ENABLED;

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      got  ${a}\n      want ${e}`}`);
}

/** The worker's SSRF guard and the app's link checks: pure, no database. */
async function verifyGuards() {
  const guard = await import("../services/media-worker/src/net-guard");
  const ingest = await import("../lib/media/ingest");

  const blocked = [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "100.127.255.255", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "2001:db8::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "0:0:0:0:0:ffff:192.168.0.1", "::ffff:a9fe:a9fe",
    "64:ff9b::a00:1", "2002:a00:1::1", "[::1]", "fe80::1%eth0", "not-an-ip",
  ];
  const allowed = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8"];
  check("worker guard blocks private/loopback/link-local/CGNAT/multicast/unspecified v4+v6 and mapped forms",
    blocked.filter((ip) => !guard.isBlockedIp(ip)), []);
  check("worker guard allows public v4/v6", allowed.filter((ip) => guard.isBlockedIp(ip)), []);

  const shapeRefused = (u: string) => {
    try {
      guard.checkUrlShape(u);
      return false;
    } catch {
      return true;
    }
  };
  check(
    "worker refuses non-http(s), credentials, local names and private IP literals",
    ["file:///etc/passwd", "ftp://example.com/a.mp4", "gopher://x", "http://user:pw@example.com/a.mp4", "http://localhost/a.mp4",
      "http://svc.internal/a", "http://box.local/a", "http://127.0.0.1/a", "http://[::1]/a", "http://[::ffff:127.0.0.1]/a",
      "http://169.254.169.254/latest/meta-data", "http://0x7f.1/a", "http://2130706433/a"].filter((u) => !shapeRefused(u)),
    []
  );
  check("worker accepts a public http(s) link", ["https://cdn.example.com/a.mp4", "http://93.184.216.34/v.mp4"].filter(shapeRefused), []);

  // The connect-time lookup: one private answer among public ones is enough to refuse.
  type Addr = { address: string; family: number };
  const fakeDns = (table: Record<string, Addr[]>) =>
    guard.makeGuardedLookup((host, cb) => (table[host] ? cb(null, table[host]) : cb(Object.assign(new Error("nx"), { code: "ENOTFOUND" }), [])));
  const lookup = fakeDns({
    "public.test": [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700::1", family: 6 }],
    "rebind.test": [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }],
    "mapped.test": [{ address: "::ffff:127.0.0.1", family: 6 }],
  });
  const run = (host: string, opts: object) =>
    new Promise<{ code: string | null; result: unknown }>((resolve) =>
      lookup(host, opts, (err, address, family) =>
        resolve({ code: err ? (err.code ?? "ERR") : null, result: err ? null : Array.isArray(address) ? address.length : [address, family] })
      )
    );
  check("lookup hands back the vetted public address", await run("public.test", {}), { code: null, result: ["93.184.216.34", 4] });
  check("lookup with all:true (autoSelectFamily) returns every vetted address", await run("public.test", { all: true }), { code: null, result: 2 });
  check("lookup refuses a name with any private answer", (await run("rebind.test", { all: true })).code, "EBLOCKEDADDRESS");
  check("lookup refuses an IPv4-mapped loopback answer", (await run("mapped.test", {})).code, "EBLOCKEDADDRESS");
  check("lookup passes NXDOMAIN through", (await run("missing.test", {})).code, "ENOTFOUND");

  // App side, before anything is created.
  const appRefuses = (u: string) => {
    try {
      ingest.validateImportUrl(u);
      return false;
    } catch {
      return true;
    }
  };
  check(
    "app refuses bad import links up front",
    ["javascript:alert(1)", "file:///etc/passwd", "https://u:p@example.com/a.mp4", "http://localhost:3000/a.mp4", "http://10.0.0.5/a.mp4",
      "http://[::1]/a.mp4", "http://169.254.169.254/", "not a url", `https://example.com/${"a".repeat(2100)}`].filter((u) => !appRefuses(u)),
    []
  );
  check("app accepts a public link (and drops the fragment)", ingest.validateImportUrl("https://example.com/v.mp4#t=10").toString(), "https://example.com/v.mp4");
  const guess = (u: string) => {
    try {
      const g = ingest.guessImportType(new URL(u));
      return [g.mediaKind, g.contentType, g.ext];
    } catch (e) {
      return (e as { code?: string }).code ?? "error";
    }
  };
  check(
    "kind from the extension: audio, video, default video, non-media refused",
    [guess("https://x.test/a.MP3"), guess("https://x.test/b.mov?x=1"), guess("https://x.test/download.php?id=3"), guess("https://x.test/c.pdf")],
    [["AUDIO", "audio/mpeg", "mp3"], ["VIDEO", "video/quicktime", "mov"], ["VIDEO", "application/octet-stream", "bin"], "not_media"]
  );
}

async function main() {
  await verifyGuards();

  const { rawPrisma } = await import("../lib/db/raw-client");
  const { runWithContext } = await import("../lib/db/tenant-context");
  const jobs = await import("../lib/media/jobs");
  const { importMediaFromUrl } = await import("../lib/media/ingest");

  const tenant = await rawPrisma.tenant.findFirst({ select: { id: true, storageUsedBytes: true } });
  if (!tenant) {
    console.log("No tenant in this database; nothing to verify against.");
    return;
  }
  // The generated client selects MediaJob.payload and may write INGEST_URL, so
  // every database check needs the schema pushed first.
  const schemaReady = await rawPrisma
    .$queryRawUnsafe<{ kind: boolean; payload: boolean }[]>(
      `SELECT
         EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'MediaJobKind' AND e.enumlabel = 'INGEST_URL') AS kind,
         EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'MediaJob' AND column_name = 'payload') AS payload`
    )
    .then((r) => [Boolean(r[0]?.kind), Boolean(r[0]?.payload)])
    .catch(() => [false, false]);
  if (!schemaReady[0] || !schemaReady[1]) {
    const missing = [!schemaReady[0] && "MediaJobKind.INGEST_URL", !schemaReady[1] && "MediaJob.payload"].filter(Boolean).join(", ");
    console.log(`SKIP  all database checks: this database lacks ${missing} (run \`prisma db push\`).`);
    await rawPrisma.$disconnect();
    if (failed) {
      console.error(`\n${failed} media job check(s) failed.`);
      process.exit(1);
    }
    console.log("\nPure checks passed; database checks skipped.");
    return;
  }
  const importedIds: string[] = [];
  const usedBefore = tenant.storageUsedBytes;
  const rand = Math.random().toString(36).slice(2, 10);
  const item = await rawPrisma.libraryItem.create({
    data: {
      tenantId: tenant.id,
      name: `verify-media-jobs-${rand}.mp4`,
      key: `tenants/${tenant.id}/library/verify-${rand}.mp4`,
      contentType: "video/mp4",
      mediaKind: "VIDEO",
      sizeBytes: BigInt(1000),
    },
  });
  const asTenant = <T>(fn: () => Promise<T>) =>
    runWithContext({ mode: "tenant-admin", tenantId: tenant.id }, fn) as Promise<T>;
  const itemState = () =>
    rawPrisma.libraryItem.findUnique({
      where: { id: item.id },
      select: { processingStatus: true, processingProgress: true, processingError: true, durationSeconds: true, derivedBytes: true },
    });
  const prefix = jobs.outputPrefixFor(tenant.id, item.id);

  /** Claim the job for `itemId` only; anything else claimed is handed straight back. */
  const claimFor = async (itemId: string, worker: string, kinds: ("VIDEO_HLS" | "AUDIO_PROBE" | "INGEST_URL")[]) => {
    for (let i = 0; i < 10; i++) {
      const j = await jobs.claimNextJob(worker, kinds);
      if (!j) return null;
      if (j.itemId === itemId) return j;
      await rawPrisma.mediaJob.update({
        where: { id: j.id },
        data: { status: "QUEUED", lockedUntil: null, workerId: null, attempt: { decrement: 1 } },
      });
    }
    return null;
  };
  const usedNow = async () =>
    (await rawPrisma.tenant.findUnique({ where: { id: tenant.id }, select: { storageUsedBytes: true } }))!.storageUsedBytes;

  async function verifyIngest() {
    const url = "https://media.example.com/lectures/Intro%20Lesson.mp4?sig=abc";
    const imported = await asTenant(() =>
      importMediaFromUrl({ tenantId: tenant!.id, actorUserId: null, url, title: "Intro lesson", description: "  " })
    );
    importedIds.push(imported.id);
    const queued = await rawPrisma.mediaJob.findMany({ where: { itemId: imported.id }, select: { kind: true, status: true, payload: true } });
    check(
      "import creates a pending item (0 bytes, QUEUED, file name only) and one INGEST_URL job carrying the link",
      [Number(imported.sizeBytes), imported.originalFilename, imported.processingStatus, imported.mediaKind, imported.contentType,
        imported.key.startsWith(`tenants/${tenant!.id}/library/`) && imported.key.endsWith(".mp4"), imported.description, queued],
      [0, "Intro Lesson.mp4", "QUEUED", "VIDEO", "video/mp4", true, null, [{ kind: "INGEST_URL", status: "QUEUED", payload: { url } }]]
    );

    check("a VIDEO_HLS-only worker never gets the import", await claimFor(imported.id, "w-old", ["VIDEO_HLS", "AUDIO_PROBE"]), null);
    const ij = await claimFor(imported.id, "w-ingest", ["INGEST_URL"]);
    check(
      "claim hands out the link, the destination key and a content-type hint",
      [ij?.kind, ij?.ingest?.url, ij?.ingest?.destKey === imported.key, ij?.source.key === imported.key, ij?.ingest?.contentTypeHint,
        (ij?.ingest?.maxBytes ?? 0) > 0 && (ij?.ingest?.maxBytes ?? 0) <= jobs.MAX_INGEST_BYTES],
      ["INGEST_URL", url, true, true, "video/mp4", true]
    );
    check("the heartbeat works for an import", await jobs.heartbeatJob(ij!.id, "w-ingest", 30), true);
    check(
      "a stranger cannot complete the import",
      [await jobs.completeJob(ij!.id, "w-other", { sizeBytes: 1, contentType: "video/mp4" }), (await rawPrisma.mediaJob.findUnique({ where: { id: ij!.id } }))?.status],
      [false, "RUNNING"]
    );

    const usedBeforeIngest = await usedNow();
    const ok = await jobs.completeJob(ij!.id, "w-ingest", { sizeBytes: 12_345, contentType: "video/mp4" });
    const landed = await rawPrisma.libraryItem.findUnique({
      where: { id: imported.id },
      select: { sizeBytes: true, contentType: true, originalFilename: true, processingStatus: true },
    });
    const followUp = await rawPrisma.mediaJob.findMany({
      where: { itemId: imported.id },
      orderBy: { createdAt: "asc" },
      select: { kind: true, status: true },
    });
    check(
      "completion records size and type, keeps the file name, and queues VIDEO_HLS",
      [ok, Number(landed?.sizeBytes), landed?.contentType, landed?.originalFilename, landed?.processingStatus, followUp],
      [true, 12_345, "video/mp4", "Intro Lesson.mp4", "QUEUED", [{ kind: "INGEST_URL", status: "SUCCEEDED" }, { kind: "VIDEO_HLS", status: "QUEUED" }]]
    );
    check("quota grew by the imported bytes", Number((await usedNow()) - usedBeforeIngest), 12_345);
    const hls = await claimFor(imported.id, "w-hls", ["VIDEO_HLS"]);
    check("the follow-up VIDEO_HLS job reads the imported object", [hls?.kind, hls?.source.key, hls?.source.sizeBytes, hls?.ingest], ["VIDEO_HLS", imported.key, 12_345, null]);
    if (hls) await jobs.failJob(hls.id, "w-hls", "verify: stop here", false);

    // A link with no extension guesses video, but the server said audio: it becomes AUDIO_PROBE.
    const audio = await asTenant(() =>
      importMediaFromUrl({ tenantId: tenant!.id, actorUserId: null, url: "https://media.example.com/get?id=7", title: "Podcast" })
    );
    importedIds.push(audio.id);
    const aj = await claimFor(audio.id, "w-ingest", ["INGEST_URL"]);
    check("an extension-less link is a VIDEO guess with a generic hint", [audio.mediaKind, aj?.ingest?.contentTypeHint], ["VIDEO", "application/octet-stream"]);
    await jobs.completeJob(aj!.id, "w-ingest", { sizeBytes: 2_000, contentType: "audio/mpeg; charset=binary" });
    const audioAfter = await rawPrisma.libraryItem.findUnique({ where: { id: audio.id }, select: { mediaKind: true, contentType: true } });
    const audioJobs = await rawPrisma.mediaJob.findMany({ where: { itemId: audio.id, status: "QUEUED" }, select: { kind: true } });
    check("…the server's audio type switches it to AUDIO and queues AUDIO_PROBE", [audioAfter, audioJobs], [{ mediaKind: "AUDIO", contentType: "audio/mpeg" }, [{ kind: "AUDIO_PROBE" }]]);

    // A failed import is FAILED like any job, and Retry fetches again.
    const broken = await asTenant(() =>
      importMediaFromUrl({ tenantId: tenant!.id, actorUserId: null, url: "https://media.example.com/missing.mp4", title: "Broken" })
    );
    importedIds.push(broken.id);
    const bj = await claimFor(broken.id, "w-ingest", ["INGEST_URL"]);
    const bf = await jobs.failJob(bj!.id, "w-ingest", "media.example.com answered HTTP 404 (file not found).", false);
    const brokenAfter = await rawPrisma.libraryItem.findUnique({ where: { id: broken.id }, select: { processingStatus: true, processingError: true } });
    check("a non-retryable import failure marks the item FAILED with the reason", [bf.willRetry, brokenAfter?.processingStatus, brokenAfter?.processingError],
      [false, "FAILED", "media.example.com answered HTTP 404 (file not found)."]);
    await asTenant(() => jobs.enqueueMediaJob(broken));
    const retried = await rawPrisma.mediaJob.findFirst({ where: { itemId: broken.id, status: "QUEUED" }, select: { kind: true, payload: true } });
    check("Retry on a failed import queues INGEST_URL again with the same link", retried, { kind: "INGEST_URL", payload: { url: "https://media.example.com/missing.mp4" } });
    const rj = await claimFor(broken.id, "w-ingest", ["INGEST_URL"]);
    check("…and the retried job is claimed with that link", rj?.ingest?.url, "https://media.example.com/missing.mp4");
    if (rj) await jobs.failJob(rj.id, "w-ingest", "verify: stop here", false);
  }

  try {
    check("a video is queued", await asTenant(() => jobs.enqueueMediaJob(item)), true);
    check("…and the item says so", (await itemState())?.processingStatus, "QUEUED");
    check(
      "a PDF is never queued",
      await asTenant(() => jobs.enqueueMediaJob({ ...item, mediaKind: "PDF" })),
      false
    );

    // Only claim OUR job: other tenants' real jobs may be waiting too.
    const claimMine = async (worker: string) => {
      for (let i = 0; i < 10; i++) {
        const j = await jobs.claimNextJob(worker, ["VIDEO_HLS"]);
        if (!j) return null;
        if (j.itemId === item.id) return j;
        // Not ours: hand it straight back untouched.
        await rawPrisma.mediaJob.update({
          where: { id: j.id },
          data: { status: "QUEUED", lockedUntil: null, workerId: null, attempt: { decrement: 1 } },
        });
        return null;
      }
      return null;
    };

    const j1 = await claimMine("w1");
    check("w1 claims it, attempt 1, with the item's output prefix", [j1?.attempt, j1?.outputPrefix, j1?.ladder], [1, prefix, [720, 480, 360]]);
    check("w2 cannot claim the same job while w1 holds the lease", await claimMine("w2"), null);
    check("item is PROCESSING", (await itemState())?.processingStatus, "PROCESSING");

    check("a stranger's heartbeat is refused", await jobs.heartbeatJob(j1!.id, "w2", 10), false);
    check("the owner's heartbeat extends the lease", await jobs.heartbeatJob(j1!.id, "w1", 40), true);
    check("progress reaches the item", (await itemState())?.processingProgress, 40);

    const f1 = await jobs.failJob(j1!.id, "w1", "S3 timed out", true);
    check("a retryable failure is re-queued for later", [f1.accepted, f1.willRetry, (f1.nextAttemptAt?.getTime() ?? 0) > Date.now()], [true, true, true]);
    check("…and is not claimable before its time", await claimMine("w2"), null);

    await rawPrisma.mediaJob.update({ where: { id: j1!.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    const j2 = await claimMine("w2");
    check("once due, another worker picks it up as attempt 2", j2?.attempt, 2);

    // w2 dies: its lease lapses and w1 takes over.
    await rawPrisma.mediaJob.update({ where: { id: j1!.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const j3 = await claimMine("w1");
    check("a lapsed lease is reclaimed (attempt 3)", j3?.attempt, 3);
    check("the dead worker's heartbeat now gets 'lost'", await jobs.heartbeatJob(j1!.id, "w2", 50), false);
    check(
      "…and so does its completion",
      await jobs.completeJob(j1!.id, "w2", { durationSeconds: 1, width: 1, height: 1, posterKey: null, hlsMasterKey: null, renditions: [], derivedBytes: 0 }),
      false
    );

    const done = await jobs.completeJob(j1!.id, "w1", {
      durationSeconds: 183.4,
      width: 1280,
      height: 720,
      posterKey: `${prefix}poster.jpg`,
      hlsMasterKey: `${prefix}hls/master.m3u8`,
      renditions: [{ name: "720p", width: 1280, height: 720, bandwidth: 3_128_000, playlistKey: `${prefix}hls/720p/index.m3u8` }],
      derivedBytes: 5000,
    });
    const after = await itemState();
    check("the owner completes it: item READY with length and derived bytes", [done, after?.processingStatus, after?.durationSeconds, Number(after?.derivedBytes)], [true, "READY", 183, 5000]);
    const usedAfter = (await rawPrisma.tenant.findUnique({ where: { id: tenant.id }, select: { storageUsedBytes: true } }))!.storageUsedBytes;
    check("quota grew by the derived bytes", Number(usedAfter - usedBefore), 5000);

    // Reprocess, then the item is deleted mid-run: the worker must learn it lost the job.
    await asTenant(() => jobs.enqueueMediaJob(item));
    const j4 = await claimMine("w1");
    await asTenant(() => jobs.cancelMediaJobs(item.id));
    check("cancelling (item deleted / re-queued) makes the next heartbeat 'lost'", await jobs.heartbeatJob(j4!.id, "w1", 10), false);

    // A file that kills the worker every time must end FAILED, not loop.
    await asTenant(() => jobs.enqueueMediaJob(item));
    const j5 = await claimMine("w1");
    await rawPrisma.mediaJob.update({ where: { id: j5!.id }, data: { attempt: 3, lockedUntil: new Date(Date.now() - 1000) } });
    check("a job reclaimed past maxAttempts is not handed out", await claimMine("w2"), null);
    const exhausted = await itemState();
    check("…the item is FAILED with a reason", [exhausted?.processingStatus, !!exhausted?.processingError], ["FAILED", true]);

    // Output outside the item's folder is refused.
    await asTenant(() => jobs.enqueueMediaJob(item));
    const j6 = await claimMine("w1");
    await jobs.completeJob(j6!.id, "w1", {
      durationSeconds: 1,
      width: 1,
      height: 1,
      posterKey: `tenants/someone-else/library/x/poster.jpg`,
      hlsMasterKey: null,
      renditions: [],
      derivedBytes: 1,
    });
    check("a result pointing outside the item's folder fails the job", (await itemState())?.processingStatus, "FAILED");

    // ---- INGEST_URL: import → claim → complete → the normal job is queued ----
    await verifyIngest();
  } finally {
    for (const id of importedIds) await rawPrisma.libraryItem.delete({ where: { id } }).catch(() => {});
    await rawPrisma.libraryItem.delete({ where: { id: item.id } }).catch(() => {});
    const now = await rawPrisma.tenant.findUnique({ where: { id: tenant.id }, select: { storageUsedBytes: true } });
    if (now && now.storageUsedBytes !== usedBefore) {
      await rawPrisma.tenant.update({ where: { id: tenant.id }, data: { storageUsedBytes: usedBefore } });
    }
    await rawPrisma.$disconnect();
  }

  if (failed) {
    console.error(`\n${failed} media job check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll media job checks passed (throwaway rows removed).");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
