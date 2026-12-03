# media-worker

A stateless worker that processes the video and audio uploaded to the LMS library:

- **VIDEO_HLS**: probes the file, extracts a poster frame and transcodes it to an HLS ladder
  (fMP4 segments, 720p/480p/360p by the short side). It uploads the results under the item's
  output prefix.
- **AUDIO_PROBE**: reads the duration and computes about 800 waveform peaks. Nothing is uploaded.
- **INGEST_URL**: streams a remote http(s) file into the item's source key behind an SSRF guard (`src/net-guard.ts`). Then the app queues one of the jobs above.

It runs in its own container. It never imports app code and never touches Postgres. It talks
to the app only through four internal HTTP endpoints (`claim`, `heartbeat`, `complete`,
`fail`, authenticated with `MEDIA_WORKER_TOKEN`) and to the bucket with its own S3
credentials. The contract is [`docs/media-pipeline.md`](../../docs/media-pipeline.md), and the
app side of it is `lib/media/jobs.ts`.

Node 24 runs the TypeScript sources directly (type stripping), so there is no build step. The
code uses only erasable syntax and imports local files with explicit `.ts` extensions. The
only runtime dependency is `@aws-sdk/client-s3`. `ffmpeg` and `ffprobe` come from the
image's Debian packages.

## Layout

| File | Role |
|---|---|
| `src/main.ts` | Runs the loop: claim, download, process, upload, complete/fail. Also heartbeats, handles shutdown and writes the health file. |
| `src/api.ts` | Typed client for the internal API. It handles the `{ data, error }` envelope, treats 409 as a lost lease and retries transient errors. |
| `src/s3.ts` | Streaming download, recursive upload with content types and cache headers (8 at a time), and cleanup. |
| `src/ffmpeg.ts` | Wraps `ffprobe` (JSON) and `ffmpeg` (with `-progress`). Supports abort (SIGKILL), keeps a stderr tail and classifies failures. |
| `src/jobs/video-hls.ts` | Video job core: probe, rung plan, poster, HLS encode, playlist checks. |
| `src/jobs/audio-probe.ts` | Audio job core: duration and peaks. |
| `src/jobs/ingest-url.ts` | URL import: guarded GET with manual redirects, caps and timeouts, streamed into a multipart upload. |
| `src/net-guard.ts` | SSRF guard: URL shape, blocked IP ranges, and the pinned DNS `lookup`. |
| `src/cli.ts` | Local test mode. Runs the same job code on local files, with no app or S3. |
| `src/env.ts` | Reads and validates the environment. |

## Environment

| Variable | Default | |
|---|---|---|
| `APP_URL` | (required) | Base URL of the LMS, e.g. `https://prismalms.com`. The worker calls `${APP_URL}/api/internal/media/jobs/*`. |
| `MEDIA_WORKER_TOKEN` | (required) | At least 24 characters. Must equal the app's `MEDIA_WORKER_TOKEN`. While the app has none set, its internal routes answer 404. |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | (required) | The app's bucket. The credentials need Get/Put/Delete/List on `tenants/*/library/*`. |
| `S3_ENDPOINT` | AWS | Set this for MinIO or another S3-compatible store. |
| `S3_REGION` | `us-east-1` | |
| `S3_FORCE_PATH_STYLE` | `true` when `S3_ENDPOINT` is set | Same rule as the app. |
| `WORKER_CONCURRENCY` | `1` | Jobs in flight per replica. ffmpeg already uses every core for one encode, so add replicas before raising this. |
| `WORK_DIR` | `/tmp/media` | Scratch space. Each job gets `WORK_DIR/<jobId>`, which is always deleted afterwards. |
| `POLL_MS` | `5000` | Idle poll interval (±20 % jitter). |
| `WORKER_ID` | `<hostname>-<pid>` | Shown in the job row. |
| `FFMPEG_THREADS` | `0` (auto) | Caps ffmpeg's encoder threads. |
| `LOG_LEVEL` | `info` | Set to `debug` to also log heartbeats and the full ffmpeg command line. |

An invalid configuration stops the worker at startup, and the error lists every problem.

## How a job runs

1. `POST /claim` with `kinds: ["VIDEO_HLS","AUDIO_PROBE","INGEST_URL"]`. When nothing is due, the worker sleeps for `POLL_MS`. When the app is unreachable, it backs off exponentially up to 60 s and logs `claim_failed` with the cause.
2. It creates `WORK_DIR/<jobId>` and checks free disk space: video needs 3 × the source size + 500 MB, audio the source size + 100 MB. Too little space is a retryable failure.
3. It downloads the source, then processes it:
   - **Video:** ffprobe reads the duration, the display size (sample aspect ratio and rotation applied) and the audio stream. The poster frame is taken at `min(10 % of duration, 5 s)`, falling back to the first frame. Then the HLS encode runs (command below), and every playlist is checked: each URI must be relative to its own playlist and point at a file that exists.
   - **Audio:** ffprobe reads the duration, then ffmpeg decodes to 8 kHz mono s16le on stdout. The loudest sample per bucket gives about 800 peaks, normalised so the loudest bucket is 1.
4. It uploads `out/` to `outputPrefix`, in this order: segments, init files and the poster, then the media playlists, then `master.m3u8`.
5. It calls `POST /complete`. If that answers 409, the worker deletes the objects it wrote.

Throughout the job the worker sends a heartbeat every 20 s. It sends one early when progress has moved 5 points, at most once every 3 s. Progress runs 0–5 % for the poster, 5–90 % for the encode and 90–100 % for the upload. If a heartbeat answers **409**, the lease is gone: the worker kills ffmpeg, deletes the objects it had written, deletes its work directory and does **not** call complete or fail.

Failures are reported with `retryable: false` when the input is at fault: no video or audio stream, a file ffprobe can't open, zero duration, or an encode that fails on a file that probed fine. Storage, network, disk, OOM kills and bugs are reported with `retryable: true`. The app retries after 1 m, 10 m and 1 h.

On SIGTERM or SIGINT the worker stops claiming and kills any running ffmpeg. It reports the running jobs as `fail(retryable: true, "Worker shutting down")` and exits within about 8 s. A second signal exits immediately.

### HLS encode

This is the command for a 1920×1080 source with audio. `[0:0]` and `0:1` are the probed stream indexes.

```
ffmpeg -hide_banner -nostdin -y -loglevel warning -progress pipe:1 -nostats -i SRC \
  -filter_complex "[0:0]split=3[s0][s1][s2];[s0]scale=1280:720:flags=bicubic,setsar=1,format=yuv420p[v0];[s1]scale=854:480:flags=bicubic,setsar=1,format=yuv420p[v1];[s2]scale=640:360:flags=bicubic,setsar=1,format=yuv420p[v2]" \
  -map [v0] -map [v1] -map [v2] -map 0:1 -map 0:1 -map 0:1 \
  -c:v libx264 -profile:v main -preset veryfast -crf 21 \
  -maxrate:v:0 3000k -bufsize:v:0 6000k -maxrate:v:1 1500k -bufsize:v:1 3000k -maxrate:v:2 800k -bufsize:v:2 1600k \
  -force_key_frames:v "expr:gte(t,n_forced*6)" -sc_threshold 0 \
  -c:a aac -b:a 128k -ac 2 -ar 48000 \
  -map_metadata -1 -map_chapters -1 -max_muxing_queue_size 4096 \
  -f hls -hls_time 6 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags independent_segments \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename OUT/hls/%v/seg_%05d.m4s \
  -master_pl_name master.m3u8 -var_stream_map "v:0,a:0,name:720p v:1,a:1,name:480p v:2,a:2,name:360p" \
  OUT/hls/%v/index.m3u8
```

Rungs are chosen by the source's short side: only rungs at or below it, and always at least one. A source below the lowest rung gets that rung's name at its own (even) size. A portrait source is scaled to `width = rung`. Sources above 60 fps are reduced to 60. A source without audio drops the `a:` parts and the audio maps. With more than one rendition, ffmpeg names the init segments `init_0.mp4`, `init_1.mp4`, … (one per rendition directory). With exactly one, it names it `init.mp4`. The playlists reference them relatively either way.

## Scaling

To scale, add replicas. Claiming is an optimistic lease in the app (120 s, extended by every heartbeat), so two workers can never hold the same job. A worker that dies simply stops heartbeating. Its lease lapses, and the next claim takes the job over as a new attempt. Each replica needs its own scratch disk (`WORK_DIR`), sized for about 3× the largest upload you accept. CPU is the bottleneck. As a reference point, a 20 s 1080p30 test clip took 26–38 s to become three renditions on a 12-CPU Docker Desktop VM, roughly 0.5–0.8× real time. Budget a long lecture video at about its own length or more per replica.

## Local testing

```bash
# Type-check (no build step exists)
cd services/media-worker && npm install && npx tsc --noEmit -p .

# Build the image
docker compose -f docker-compose.media.yml build media-worker

# Generate test media inside the image (ffmpeg is not needed on the host)
docker compose -f docker-compose.media.yml run --rm --no-deps media-worker \
  ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=30 -f lavfi -i sine=frequency=440:sample_rate=48000 \
  -t 20 -c:v libx264 -pix_fmt yuv420p -c:a aac /samples/a.mp4

# Run a job on local files: prints the /complete result JSON (keys relative to the out dir)
docker compose -f docker-compose.media.yml run --rm --no-deps media-worker node src/cli.ts video /samples/a.mp4 /samples/out-a
docker compose -f docker-compose.media.yml run --rm --no-deps media-worker node src/cli.ts audio /samples/d.mp3
docker compose -f docker-compose.media.yml run --rm --no-deps media-worker ffprobe -v error -show_format /samples/out-a/hls/master.m3u8
```

`--no-deps` skips MinIO, because the CLI needs neither S3 nor the app. `dev/samples/` is git-ignored. The CLI exits with 0 on success, 2 when the input was rejected (non-retryable) and 1 otherwise.

### Against the dev server

```bash
docker compose -f docker-compose.media.yml up -d --build          # MinIO + bucket + worker
docker compose -f docker-compose.media.yml logs -f media-worker
```

MinIO has stopped publishing images: `minio/minio` no longer exists on Docker Hub, and Quay refuses
the pinned tag. Set `MINIO_IMAGE` (and `MINIO_MC_IMAGE` if that image lacks `mc`) to an image you
trust before running `up`. If ports 9000/9001 are taken, set `MINIO_API_PORT`/`MINIO_CONSOLE_PORT`.

Point the app's `.env` at the local MinIO (`S3_ENDPOINT=http://localhost:9000`, `S3_BUCKET=lms`,
`minioadmin`/`minioadmin`, `S3_FORCE_PATH_STYLE=true`). Set `MEDIA_WORKER_TOKEN` to the compose value
(`dev-media-worker-token-0123456789abcdef` unless overridden) and run the dev server on
`LMS_DEV_PORT` (default 3010). The worker reaches it at `http://host.docker.internal:<port>`.

## Deploying (Dokploy)

Create a separate **Application** next to the LMS:

- Source: this repository. Build type: Dockerfile, path `services/media-worker/Dockerfile`, build context `services/media-worker`.
- Environment: `APP_URL` (the public or internal URL of the LMS), `MEDIA_WORKER_TOKEN` (same value as the LMS app), `S3_*` (same bucket as the LMS; production can use its own key limited to `tenants/*/library/*`), and optionally `WORKER_CONCURRENCY` and `FFMPEG_THREADS`.
- No ports and no domain: the worker only makes outbound calls.
- Give it enough CPU and a few GB of disk for `/tmp/media`. Stop grace period: at least 10 s.
- To scale, raise the replica count, or deploy the same image on another server with the same env.

The image has a `HEALTHCHECK`: `main.ts` touches `$WORK_DIR/.alive` every 15 s, and the container reports unhealthy if the file is older than 2 minutes.
