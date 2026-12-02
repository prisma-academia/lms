# Media pipeline

Video and audio uploaded to the library are processed by a separate service,
`services/media-worker`, which runs in its own container. The app owns all state; the worker
is stateless compute. They are coupled only through:

1. **The internal HTTP API** below (`/api/internal/media/jobs/*`). Both sides hold the same
   `MEDIA_WORKER_TOKEN`.
2. **The object storage layout** below. The worker has its own S3 credentials, reads the
   source object and writes derived objects under the item's output prefix.

The worker never connects to Postgres and never imports app code. It can run on any machine
that reaches `APP_URL` and the bucket. To scale, add replicas: claiming is an optimistic
lease, so two workers can never hold the same job.

```
upload complete ──► enqueueMediaJob()  ─► MediaJob(QUEUED) ─► LibraryItem.processingStatus = QUEUED
worker  POST /claim ───────────────────► lease 120 s, attempt+1 ─► item PROCESSING
worker  POST /:id/heartbeat (every 20 s) ► lease extended, item.processingProgress
worker  POST /:id/complete ────────────► item READY (+ duration, poster, HLS keys), quota += derivedBytes
worker  POST /:id/fail ────────────────► retry after 1 m / 10 m / 1 h, or FAILED (item FAILED + reason)
```

## Internal API

Every request sends `Authorization: Bearer <MEDIA_WORKER_TOKEN>` and `Content-Type: application/json`.
Responses use the app envelope `{ "data": ..., "error": null | { "code", "message" } }`.
When the app has no token configured, every route answers **404**.

### `POST /api/internal/media/jobs/claim`

Request: `{ "workerId": "host-1234", "kinds": ["VIDEO_HLS", "AUDIO_PROBE"] }`

Response 200: `{ "data": { "job": Job | null } }`. When it is `null`, nothing is due; poll again after `POLL_MS`.

```jsonc
// Job
{
  "id": "cm…",
  "kind": "VIDEO_HLS",            // or "AUDIO_PROBE"
  "attempt": 1,                   // 1-based, this attempt
  "leaseSeconds": 120,            // heartbeat well inside this
  "tenantId": "cm…",
  "itemId": "cm…",
  "source": { "key": "tenants/T/library/ab12.mp4", "contentType": "video/mp4", "sizeBytes": 123456789 },
  "outputPrefix": "tenants/T/library/ITEM_ID/",   // always ends with "/"
  "ladder": [720, 480, 360]       // target short-side heights, VIDEO_HLS only
}
```

### `POST /api/internal/media/jobs/:id/heartbeat`

Request: `{ "workerId": "…", "progress": 0-100 }`
- **200** `{ "data": { "leaseSeconds": 120 } }`: the lease is extended.
- **409**: the lease was lost, or the job was cancelled (the item was deleted, or the job was re-queued). The worker must stop at once (kill ffmpeg), delete its work directory, and **not** call complete or fail.

### `POST /api/internal/media/jobs/:id/complete`

```jsonc
{
  "workerId": "…",
  "result": {
    "durationSeconds": 183,              // integer, rounded
    "width": 1920, "height": 1080,       // display dimensions after rotation; null for audio
    "posterKey": "tenants/T/library/ITEM_ID/poster.jpg",   // null for audio
    "hlsMasterKey": "tenants/T/library/ITEM_ID/hls/master.m3u8",  // null for audio
    "renditions": [ { "name": "720p", "width": 1280, "height": 720, "bandwidth": 3000000,
                      "playlistKey": "tenants/T/library/ITEM_ID/hls/720p/index.m3u8" } ],
    "derivedBytes": 98765432,            // sum of every object the worker wrote for this attempt
    "peaks": [0.12, 0.5]                 // AUDIO_PROBE only: ~800 values in 0..1
  }
}
```
- **200**: the item is now READY.
- **409**: the lease was lost or the job was cancelled. The worker should delete what it wrote under `outputPrefix` (best effort).

### `POST /api/internal/media/jobs/:id/fail`

Request: `{ "workerId": "…", "error": "No video stream found", "retryable": false }`
- **200** `{ "data": { "willRetry": true, "nextAttemptAt": "…" } }`.

Use `retryable: false` for problems with the input, which another attempt can't fix: no video stream, a corrupt file, a duration of zero. Network, S3 and out-of-disk errors are retryable. The app retries after 1 m, 10 m and 1 h, up to `maxAttempts` (3). After that the item is FAILED, and staff see `error` together with a Retry button.

## Storage layout

```
tenants/{tenantId}/library/{rand}.{ext}                 source (uploaded by the browser)
tenants/{tenantId}/library/{itemId}/poster.jpg          poster, JPEG, ≤1280 px wide
tenants/{tenantId}/library/{itemId}/hls/master.m3u8     master playlist (relative variant URIs)
tenants/{tenantId}/library/{itemId}/hls/{name}/index.m3u8   media playlist per rendition
tenants/{tenantId}/library/{itemId}/hls/{name}/init.mp4     fMP4 init segment (name may vary)
tenants/{tenantId}/library/{itemId}/hls/{name}/*.m4s        6-second fMP4 segments
```

- **Relative URIs.** Every URI inside a playlist must be relative to that playlist's own location. The app's stream route resolves them that way, then rewrites them to short-lived signed URLs. Nothing in `hls/` is ever fetched by its plain URL: the bucket isn't publicly readable under `library/`.
- **Content types.** Use `application/vnd.apple.mpegurl` for `.m3u8`, `video/mp4` for `.mp4`, `video/iso.segment` for `.m4s` and `image/jpeg` for the poster. Segments and init files are immutable: `Cache-Control: public, max-age=31536000, immutable`.
- **Re-processing.** A later attempt overwrites the same keys. The app deletes the whole `{itemId}/` prefix when the item is deleted.

## Ladder

- Renditions are 720p, 480p and 360p, by the source's **short side**, so portrait video works too. Only rungs at or below the source are produced, and at least one rung always is: a 240p source still gets one "360p" rung, encoded at its own size.
- **Video:** H.264 (main profile), `-preset veryfast`, with these caps:

  | Rendition | Peak bitrate |
  |---|---|
  | 720p | 3.0 Mbps |
  | 480p | 1.5 Mbps |
  | 360p | 0.8 Mbps |

- **Audio:** AAC 128 kbps stereo.
- Keyframes are forced every 6 s, so segments are independent and aligned across renditions.

## App side

| Concern | Where |
|---|---|
| Queue, lease, retries | `lib/media/jobs.ts` |
| Internal routes | `app/api/internal/media/jobs/**` |
| Playback descriptor (signed URLs) | `lib/media/playback.ts` |
| HLS playlist rewriting | `app/api/media/stream/[token]/[...path]/route.ts`, `lib/media/hls-rewrite.ts` |
| Playback token (HMAC) | `lib/media/playback-token.ts` |
| Backfill existing items | `npm run media:backfill` |

## Running locally

```
docker compose -f docker-compose.media.yml up -d --build   # MinIO :9000/:9001 + bucket + media-worker
```

Point `.env` at the local MinIO (see `.env.example`), set `MEDIA_WORKER_TOKEN` to the same value as in the compose file, and start the dev server. The worker reaches the dev server at `http://host.docker.internal:<port>` (`APP_URL` in the compose file).

## Playback and access

- **One builder.** Every surface that plays media (learner library, course lessons, staff preview, admin course preview) decides access in its own context, then calls `buildPlaybackUrls` (`lib/media/playback.ts`). It returns:
  - the HLS URL (`/api/media/stream/<token>/master.m3u8`, with a 4 h HMAC token);
  - the original file (signed, 6 h), but only when a browser can stream it;
  - the poster, the subtitle tracks, and a `downloadUrl` (`Content-Disposition: attachment`) when downloading is allowed;
  - a `refreshUrl`, which the player calls when anything expires mid-session.
- **Lessons authorise by enrolment.** Access is enrolment plus lesson order (`lib/courses/lesson-access.ts`), never library grants: attaching an item to a lesson grants nothing in the library.
- **Watch progress.** The player reports the stretches it actually played. The server merges them, bounded at 2× real time (`lib/media/watch-ranges.ts`). A lesson that requires watching (`lib/media/media-gate.ts`) completes at 90% covered. Seeking to the end covers nothing.

## Deploying

Each step is a deliberate, separate action:

1. **App.** Ship it first, with `MEDIA_WORKER_TOKEN` set. Its playback is already signed, so step 4 cannot break it. The schema change is additive (new enums, columns and tables, with no unique indexes on existing tables).
2. **Worker.** Run `node scripts/provision-media-worker.mjs` (a dry run that reads prod), then add `--apply`. It:
   - creates the Dokploy app `media-worker` in lms / production;
   - shares a `MEDIA_WORKER_TOKEN` with the web app;
   - copies the S3 settings across;
   - sets `APP_URL=http://lms-web-oskp1r:3000` (dokploy-network);
   - caps the worker at 3 CPUs / 3 GB with `FFMPEG_THREADS=3`. The host has 8 CPUs and 25 GB, shared by about 30 services, the LMS among them;
   - adds the reconcile/prune schedules.

   Then redeploy the web app so it picks up the token, set `DOKPLOY_MEDIA_WORKER_APP_ID` in `.env`, and run `npm run deploy -- --worker`. To scale, raise `replicas`. A worker on another machine only needs a public `APP_URL` and the S3 credentials.

   Prod MinIO (`minio.plotbase.org`, not behind Cloudflare, so there is no request-size cap) already answers CORS for GET+Range and PUT from academy origins. Checked 2026-12-01.
3. **Backfill.** Run `npm run media:backfill` in the app container to queue existing videos.
4. **Lock-down.** Apply the bucket policy printed by `npx tsx scripts/storage-policy.ts`, then run `npx tsx scripts/storage-policy.ts --check`.

   The browser must also be able to `GET` from the bucket's origin (for hls.js and subtitle tracks), with the `ETag` header exposed for uploads. MinIO's default `MINIO_API_CORS_ALLOW_ORIGIN=*` covers both.
5. **Schedules.** Added by the provisioning script: `jobs:reconcile-storage` runs hourly and `jobs:prune-uploads` runs daily.
