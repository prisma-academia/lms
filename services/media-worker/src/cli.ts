import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ConfigError, ffmpegThreadsFrom } from "./env.ts";
import { JobError } from "./errors.ts";
import { audioJobResult, probeAudio } from "./jobs/audio-probe.ts";
import { processVideo, videoJobResult } from "./jobs/video-hls.ts";
import { log, logToStderr } from "./log.ts";

/**
 * Local test mode: the same job code as the worker, on local files, with no
 * app and no S3.
 *
 *   node src/cli.ts video <input> <outDir> [--ladder 720,480,360]
 *   node src/cli.ts audio <input>
 *
 * Progress and logs go to stderr; stdout gets one JSON document: the `result`
 * the worker would send to /complete (keys relative to <outDir>), plus details.
 * Exit code 0 = success, 2 = the input was rejected (non-retryable), 1 = other.
 */

const USAGE = `Usage:
  node src/cli.ts video <input> <outDir> [--ladder 720,480,360]
  node src/cli.ts audio <input>`;

logToStderr();

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function dirBytes(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    files++;
    bytes += (await stat(path.join(entry.parentPath, entry.name))).size;
  }
  return { files, bytes };
}

function progressLogger(label: string): (f: number) => void {
  let last = -1;
  return (f) => {
    const pct = Math.floor(f * 100);
    if (pct >= last + 10 || (pct === 100 && last !== 100)) {
      last = pct;
      log("info", "progress", { job: label, progress: pct });
    }
  };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const ladderAt = args.indexOf("--ladder");
  let ladder: number[] | undefined;
  if (ladderAt >= 0) {
    ladder = (args[ladderAt + 1] ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
    args.splice(ladderAt, 2);
    if (ladder.length === 0) {
      process.stderr.write(`--ladder needs comma-separated heights\n${USAGE}\n`);
      return 1;
    }
  }
  const [mode, input, outDir] = args;

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(Object.assign(new Error("Interrupted"), { name: "AbortError" })));

  const started = Date.now();
  try {
    if (mode === "video" && input && outDir) {
      const out = path.resolve(outDir);
      await mkdir(out, { recursive: true });
      if ((await readdir(out)).length > 0) {
        process.stderr.write(`Output directory is not empty: ${out}\n`);
        return 1;
      }
      const local = await processVideo(path.resolve(input), out, {
        ladder,
        threads: ffmpegThreadsFrom(),
        signal: controller.signal,
        onProgress: progressLogger("video"),
      });
      const { files, bytes } = await dirBytes(out);
      printJson({
        ok: true,
        kind: "VIDEO_HLS",
        input,
        outDir: out,
        elapsedMs: Date.now() - started,
        files,
        probe: { durationSeconds: local.durationSeconds, width: local.width, height: local.height, rotation: local.rotation, hasAudio: local.hasAudio },
        ffmpeg: ["ffmpeg", ...local.ffmpegArgs].map((a) => (/[\s"';|]/.test(a) ? JSON.stringify(a) : a)).join(" "),
        result: videoJobResult(local, "", bytes),
      });
      return 0;
    }

    if (mode === "audio" && input) {
      const local = await probeAudio(path.resolve(input), { signal: controller.signal, onProgress: progressLogger("audio") });
      const result = audioJobResult(local);
      printJson({
        ok: true,
        kind: "AUDIO_PROBE",
        input,
        elapsedMs: Date.now() - started,
        probe: {
          durationSeconds: local.durationSeconds,
          decodedSeconds: local.decodedSeconds,
          codec: local.codec,
          channels: local.channels,
          sampleRate: local.sampleRate,
          peakCount: local.peaks.length,
        },
        result,
      });
      return 0;
    }

    process.stderr.write(`${USAGE}\n`);
    return 1;
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    const retryable = err instanceof JobError ? err.retryable : true;
    printJson({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      retryable,
      detail: err instanceof JobError ? err.detail?.slice(-1500) : err instanceof Error ? err.stack : undefined,
      elapsedMs: Date.now() - started,
    });
    return retryable ? 1 : 2;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  }
);
