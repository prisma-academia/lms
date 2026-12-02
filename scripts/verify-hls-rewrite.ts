/**
 * HLS playlist rewriting and playback-token invariants.
 *
 * The bucket does not serve library media publicly, so every playlist is
 * rewritten by the app: variants back to the stream route, segments to
 * presigned URLs. A bug here is either a video that won't play or a playlist
 * that can be made to sign objects outside its item. Pure — no S3, no DB.
 *
 *   npm run verify:hls-rewrite
 */
process.env.SESSION_SECRET ??= "verify-hls-rewrite-secret-0123456789";
import {
  isMasterPlaylist,
  mediaPlaylistKeys,
  resolvePlaylistUri,
  rewriteMasterPlaylist,
  rewriteMediaPlaylist,
} from "../lib/media/hls-rewrite";

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      got  ${a}\n      want ${e}`}`);
}

const ROOT = "tenants/t1/library/item1/hls";
const MASTER_KEY = `${ROOT}/master.m3u8`;

const master = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  '#EXT-X-STREAM-INF:BANDWIDTH=3128000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
  "720p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=928000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
  "360p/index.m3u8",
  "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1x1",
  "../../../../other-tenant/secret.m3u8",
  "",
].join("\r\n");

check("a master playlist is recognised", [isMasterPlaylist(master), isMasterPlaylist("#EXTM3U\n#EXTINF:6,\na.m4s")], [true, false]);

const rewrittenMaster = rewriteMasterPlaylist(master, MASTER_KEY, (rel) => `/api/media/stream/TOKEN/${rel}`);
check(
  "variants point back at the stream route; an escaping variant is dropped with its tag",
  rewrittenMaster.split("\n").filter((l) => l && !l.startsWith("#EXT-X-VERSION") && !l.startsWith("#EXT-X-INDEP")),
  [
    "#EXTM3U",
    '#EXT-X-STREAM-INF:BANDWIDTH=3128000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
    "/api/media/stream/TOKEN/720p/index.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=928000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
    "/api/media/stream/TOKEN/360p/index.m3u8",
  ]
);

const MEDIA_KEY = `${ROOT}/720p/index.m3u8`;
const media = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:6",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="init.mp4"',
  "#EXTINF:6.000000,",
  "seg_00001.m4s",
  "#EXTINF:6.000000,",
  "seg_00002.m4s",
  "#EXTINF:2.5,",
  "https://evil.example/steal.m4s",
  "#EXT-X-ENDLIST",
].join("\n");

const keys = mediaPlaylistKeys(media, MEDIA_KEY, ROOT);
check("segment and init keys are collected; absolute URLs are not", keys, [
  `${ROOT}/720p/init.mp4`,
  `${ROOT}/720p/seg_00001.m4s`,
  `${ROOT}/720p/seg_00002.m4s`,
]);

const signed = new Map(keys.map((k) => [k, `https://s3.example/${k}?X-Amz-Signature=sig`]));
const rewrittenMedia = rewriteMediaPlaylist(media, MEDIA_KEY, ROOT, signed).split("\n");
check("the init section is signed", rewrittenMedia[4], `#EXT-X-MAP:URI="https://s3.example/${ROOT}/720p/init.mp4?X-Amz-Signature=sig"`);
check("segments are signed in place", [rewrittenMedia[6], rewrittenMedia[8]], [
  `https://s3.example/${ROOT}/720p/seg_00001.m4s?X-Amz-Signature=sig`,
  `https://s3.example/${ROOT}/720p/seg_00002.m4s?X-Amz-Signature=sig`,
]);
check(
  "an unsignable segment is dropped together with its EXTINF",
  rewrittenMedia.filter((l) => l.startsWith("#EXTINF")).length,
  2
);
check("the playlist still ends", rewrittenMedia[rewrittenMedia.length - 1], "#EXT-X-ENDLIST");

check(
  "URI resolution refuses escapes, absolute and root-relative paths",
  [
    resolvePlaylistUri(MEDIA_KEY, "../360p/index.m3u8", ROOT),
    resolvePlaylistUri(MEDIA_KEY, "../../poster.jpg", ROOT),
    resolvePlaylistUri(MEDIA_KEY, "/etc/passwd", ROOT),
    resolvePlaylistUri(MEDIA_KEY, "https://x/y.m4s", ROOT),
    resolvePlaylistUri(MEDIA_KEY, "seg%201.m4s?x=1", ROOT),
  ],
  [`${ROOT}/360p/index.m3u8`, null, null, null, `${ROOT}/720p/seg 1.m4s`]
);

async function tokens() {
  const { signPlaybackToken, verifyPlaybackToken } = await import("../lib/media/playback-token");
  const t = signPlaybackToken("tenant-1", "item-1", 60);
  const claims = verifyPlaybackToken(t);
  check("a fresh token verifies to its claims", [claims?.t, claims?.i], ["tenant-1", "item-1"]);

  const [payload, sig] = t.split(".");
  const forgedPayload = Buffer.from(JSON.stringify({ t: "tenant-2", i: "item-1", e: claims!.e })).toString("base64url");
  check("a payload swapped under the same signature is rejected", verifyPlaybackToken(`${forgedPayload}.${sig}`), null);
  check("a truncated signature is rejected", verifyPlaybackToken(`${payload}.${sig.slice(0, -2)}`), null);
  check("garbage is rejected", [verifyPlaybackToken(""), verifyPlaybackToken("a.b.c"), verifyPlaybackToken("nodot")], [null, null, null]);
  check("an expired token is rejected", verifyPlaybackToken(signPlaybackToken("tenant-1", "item-1", -5)), null);
}

tokens().then(() => {
  if (failed) {
    console.error(`\n${failed} HLS check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll HLS rewrite and token checks passed.");
});
