import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { inputError, JobError } from "../errors.ts";
import { log } from "../log.ts";
import {
  classifyFfmpegFailure,
  ffprobe,
  positive,
  ratio,
  rotationOf,
  inputArgs,
  runFfmpeg,
  type ProbeResult,
} from "../ffmpeg.ts";

/**
 * VIDEO_HLS (docs/media-pipeline.md, "Ladder").
 *
 *   probe → poster.jpg → hls/{master.m3u8, <name>/index.m3u8, <name>/init*.mp4, <name>/seg_*.m4s}
 *
 * Everything here works on local files only. The output directory mirrors the
 * item's `outputPrefix`, so main.ts uploads it as-is and the CLI can inspect it.
 */

export const DEFAULT_LADDER = [720, 480, 360];

/** Peak video bitrate per rung, kbit/s (the "Ladder" table). */
const MAXRATE_K: Record<number, number> = { 1080: 6000, 720: 3000, 480: 1500, 360: 800, 240: 400 };
const AUDIO_BITRATE = 128_000;
const SEGMENT_SECONDS = 6;
/** Above this, frames are dropped to 60 fps (240 fps phone slow-motion and the like). */
const MAX_FPS = 60;

export type VideoInfo = {
  durationSeconds: number;
  /** Display size: after the sample aspect ratio and the rotation are applied. */
  width: number;
  height: number;
  rotation: number;
  fps: number | null;
  videoIndex: number;
  audioIndex: number | null;
};

export type Rung = {
  name: string;
  width: number;
  height: number;
  maxrateK: number;
  bufsizeK: number;
  /** Peak bits/s for the master playlist and the app: video maxrate + audio. */
  bandwidth: number;
};

export type LocalRendition = {
  name: string;
  width: number;
  height: number;
  bandwidth: number;
  /** Relative to the output directory, e.g. "hls/720p/index.m3u8". */
  playlist: string;
};

export type LocalVideoResult = {
  durationSeconds: number;
  width: number;
  height: number;
  rotation: number;
  hasAudio: boolean;
  /** Relative to the output directory. */
  poster: string;
  master: string;
  renditions: LocalRendition[];
  /** The HLS ffmpeg command line, for logs. */
  ffmpegArgs: string[];
};

export type JobResult = {
  durationSeconds: number;
  width: number | null;
  height: number | null;
  posterKey: string | null;
  hlsMasterKey: string | null;
  renditions: { name: string; width: number; height: number; bandwidth: number; playlistKey: string }[];
  derivedBytes: number;
  peaks?: number[] | null;
};

type Options = {
  ladder?: number[];
  signal?: AbortSignal;
  /** 0..1 over probe + poster + encode. main.ts maps it to 0–90 %. */
  onProgress?: (fraction: number) => void;
  /** 0 = let ffmpeg decide. */
  threads?: number;
};

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

export function videoInfoFromProbe(probe: ProbeResult): VideoInfo {
  // Cover art in an audio file shows up as a video stream; it is not video.
  const video = probe.streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  if (!video) throw inputError("No video stream found in the file.");
  const audio = probe.streams.find((s) => s.codec_type === "audio");

  const codedW = video.width ?? 0;
  const codedH = video.height ?? 0;
  if (codedW <= 0 || codedH <= 0) throw inputError("The video stream has no picture size.");

  const duration = positive(probe.format.duration) ?? positive(video.duration);
  if (!duration) throw inputError("The video has no duration (it may be empty or damaged).");

  // Anamorphic sources store fewer pixels than they display.
  const sar = ratio(video.sample_aspect_ratio);
  let w = sar && Math.abs(sar - 1) > 0.01 ? Math.round(codedW * sar) : codedW;
  let h = codedH;
  const rotation = rotationOf(video);
  if (rotation === 90 || rotation === 270) [w, h] = [h, w];

  const fps = ratio(video.avg_frame_rate) ?? ratio(video.r_frame_rate);

  return {
    durationSeconds: duration,
    width: w,
    height: h,
    rotation,
    fps: fps && fps < 1000 ? fps : null,
    videoIndex: video.index,
    audioIndex: audio ? audio.index : null,
  };
}

// ---------------------------------------------------------------------------
// Ladder
// ---------------------------------------------------------------------------

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

function maxrateFor(rung: number): number {
  const known = MAXRATE_K[rung];
  if (known) return known;
  // A rung the table does not know: scale 720p's cap by pixel count.
  return Math.max(300, Math.round((3000 * (rung * rung)) / (720 * 720) / 50) * 50);
}

/**
 * Rungs by the source's SHORT side, so a portrait phone video gets the same
 * quality steps as a landscape one. Never upscales; a source below the lowest
 * rung still gets that one rung, encoded at its own (even) size.
 */
export function planRungs(info: Pick<VideoInfo, "width" | "height">, ladder: number[] = DEFAULT_LADDER): Rung[] {
  const steps = [...new Set(ladder.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => b - a);
  if (steps.length === 0) steps.push(...DEFAULT_LADDER);

  const { width: w, height: h } = info;
  const portrait = h > w;
  const short = Math.min(w, h);

  const make = (rung: number, width: number, height: number): Rung => {
    const maxrateK = maxrateFor(rung);
    return { name: `${rung}p`, width, height, maxrateK, bufsizeK: maxrateK * 2, bandwidth: maxrateK * 1000 + AUDIO_BITRATE };
  };

  const fitting = steps.filter((r) => r <= short);
  if (fitting.length === 0) {
    const lowest = steps[steps.length - 1]!;
    return [make(lowest, even(w), even(h))];
  }
  return fitting.map((r) =>
    portrait ? make(r, even(r), even((h * r) / w)) : make(r, even((w * r) / h), even(r))
  );
}

// ---------------------------------------------------------------------------
// Poster
// ---------------------------------------------------------------------------

async function nonEmpty(file: string): Promise<boolean> {
  try {
    return (await stat(file)).size > 0;
  } catch {
    return false;
  }
}

/** One JPEG frame at min(10 % of the duration, 5 s), ≤1280 px wide. Falls back to the first frame. */
export async function makePoster(input: string, info: VideoInfo, outFile: string, signal?: AbortSignal): Promise<void> {
  const width = Math.min(1280, info.width);
  const height = even((info.height * width) / info.width);
  const at = Math.min(info.durationSeconds * 0.1, 5);

  const attempt = async (seconds: number) => {
    await rm(outFile, { force: true });
    await runFfmpeg(
      [
        ...(seconds > 0 ? ["-ss", seconds.toFixed(3)] : []),
        ...inputArgs(input),
        "-map", `0:${info.videoIndex}`,
        "-frames:v", "1",
        "-vf", `scale=${even(width)}:${height}:flags=bicubic,setsar=1`,
        "-q:v", "3",
        "-an", "-sn", "-dn",
        "-update", "1",
        "-f", "image2",
        outFile,
      ],
      { signal }
    );
    return nonEmpty(outFile);
  };

  let lastErr: unknown = null;
  for (const t of at > 0 ? [at, 0] : [0]) {
    try {
      if (await attempt(t)) return;
    } catch (err) {
      signal?.throwIfAborted();
      lastErr = err;
    }
  }
  if (lastErr) throw classifyFfmpegFailure(lastErr, "Extracting a poster frame");
  throw inputError("Could not extract a frame from the video.");
}

// ---------------------------------------------------------------------------
// HLS
// ---------------------------------------------------------------------------

/** The full ffmpeg argument list for the HLS encode (also shown in logs). */
export function hlsArgs(input: string, hlsDir: string, info: VideoInfo, rungs: Rung[], threads = 0): string[] {
  const n = rungs.length;
  const hasAudio = info.audioIndex != null;

  const pre: string[] = [];
  if (info.fps && info.fps > MAX_FPS + 0.5) pre.push(`fps=${MAX_FPS}`);
  // Decode once, scale per rung. Autorotation has already been applied to the
  // input, so the scale targets are display dimensions.
  const split = [...pre, `split=${n}${rungs.map((_, i) => `[s${i}]`).join("")}`].join(",");
  const graph = [
    `[0:${info.videoIndex}]${split}`,
    ...rungs.map((r, i) => `[s${i}]scale=${r.width}:${r.height}:flags=bicubic,setsar=1,format=yuv420p[v${i}]`),
  ].join(";");

  const args: string[] = [...inputArgs(input), "-filter_complex", graph];
  rungs.forEach((_, i) => args.push("-map", `[v${i}]`));
  if (hasAudio) rungs.forEach(() => args.push("-map", `0:${info.audioIndex}`));

  args.push(
    "-c:v", "libx264",
    "-profile:v", "main",
    "-preset", "veryfast",
    "-crf", "21"
  );
  rungs.forEach((r, i) => args.push(`-maxrate:v:${i}`, `${r.maxrateK}k`, `-bufsize:v:${i}`, `${r.bufsizeK}k`));
  args.push(
    "-force_key_frames:v", `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
    "-sc_threshold", "0"
  );
  if (hasAudio) args.push("-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000");
  if (threads > 0) args.push("-threads", String(threads));

  const streamMap = rungs.map((r, i) => (hasAudio ? `v:${i},a:${i},name:${r.name}` : `v:${i},name:${r.name}`)).join(" ");
  args.push(
    "-map_metadata", "-1",
    "-map_chapters", "-1",
    "-max_muxing_queue_size", "4096",
    "-f", "hls",
    "-hls_time", String(SEGMENT_SECONDS),
    "-hls_playlist_type", "vod",
    "-hls_segment_type", "fmp4",
    "-hls_flags", "independent_segments",
    "-hls_fmp4_init_filename", "init.mp4",
    "-hls_segment_filename", path.join(hlsDir, "%v", "seg_%05d.m4s"),
    "-master_pl_name", "master.m3u8",
    "-var_stream_map", streamMap,
    path.join(hlsDir, "%v", "index.m3u8")
  );
  return args;
}

const toPosix = (p: string) => p.split(path.sep).join("/");

/**
 * Rewrite every URI in a playlist so it is relative to the playlist's own
 * directory and points at a file that exists (the app resolves URIs that way
 * before signing them). Throws if a referenced file cannot be found at all.
 * Returns the resolved absolute paths it references.
 */
export async function normalizePlaylist(file: string, root: string): Promise<string[]> {
  const dir = path.dirname(file);
  const text = await readFile(file, "utf8");
  const referenced: string[] = [];

  const fix = async (uri: string): Promise<string> => {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) throw new Error(`Playlist ${toPosix(path.relative(root, file))} has an absolute URL: ${uri}`);
    const candidates = [path.resolve(dir, uri), path.join(dir, path.basename(uri))];
    for (const abs of candidates) {
      const rel = path.relative(dir, abs);
      const insideRoot = !path.relative(root, abs).startsWith("..");
      if (insideRoot && (await nonEmpty(abs))) {
        referenced.push(abs);
        return toPosix(rel);
      }
    }
    throw new Error(`Playlist ${toPosix(path.relative(root, file))} references a missing file: ${uri}`);
  };

  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith("#EXT-X-MAP:") || line.startsWith("#EXT-X-MEDIA:") || line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
      const m = /URI="([^"]*)"/.exec(line);
      if (m && m[1] !== undefined) {
        const fixed = await fix(m[1]);
        out.push(line.replace(m[0], `URI="${fixed}"`));
        continue;
      }
      out.push(line);
    } else if (line.trim() && !line.startsWith("#")) {
      out.push(await fix(line.trim()));
    } else {
      out.push(line);
    }
  }
  const next = out.join("\n");
  if (next !== text) {
    log("warn", "playlist_uris_rewritten", { playlist: toPosix(path.relative(root, file)) });
    await writeFile(file, next);
  }
  return referenced;
}

/**
 * Check what ffmpeg wrote against the plan: one media playlist per rung, a
 * master that lists exactly those, every URI relative and resolvable. Then make
 * sure every variant in the master carries BANDWIDTH and RESOLUTION.
 */
export async function finalizeHls(outDir: string, rungs: Rung[]): Promise<void> {
  const hlsDir = path.join(outDir, "hls");
  for (const r of rungs) {
    const playlist = path.join(hlsDir, r.name, "index.m3u8");
    if (!(await nonEmpty(playlist))) throw new Error(`ffmpeg wrote no playlist for ${r.name}`);
    const refs = await normalizePlaylist(playlist, outDir);
    if (!refs.some((f) => f.endsWith(".m4s"))) throw new Error(`Playlist for ${r.name} lists no segments`);
  }

  const master = path.join(hlsDir, "master.m3u8");
  if (!(await nonEmpty(master))) throw new Error("ffmpeg wrote no master playlist");
  const variants = await normalizePlaylist(master, outDir);
  const expected = rungs.map((r) => path.join(hlsDir, r.name, "index.m3u8"));
  const same = variants.length === expected.length && expected.every((e) => variants.includes(e));
  const text = await readFile(master, "utf8");
  const infs = text.split(/\r?\n/).filter((l) => l.startsWith("#EXT-X-STREAM-INF:"));
  const complete = infs.length === rungs.length && infs.every((l) => /BANDWIDTH=\d+/.test(l) && /RESOLUTION=\d+x\d+/.test(l));
  if (same && complete) return;

  // ffmpeg's master is not what we planned: write it from the plan instead.
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const r of rungs) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${r.bandwidth},RESOLUTION=${r.width}x${r.height}`, `${r.name}/index.m3u8`);
  }
  await writeFile(master, `${lines.join("\n")}\n`);
}

/**
 * The whole VIDEO_HLS job against local files: `outDir` ends up holding
 * poster.jpg and hls/…, laid out exactly like the item's output prefix.
 */
export async function processVideo(input: string, outDir: string, opts: Options = {}): Promise<LocalVideoResult> {
  const { signal, onProgress, threads = 0 } = opts;
  const progress = (f: number) => onProgress?.(Math.max(0, Math.min(1, f)));

  const info = videoInfoFromProbe(await ffprobe(input, signal));
  const rungs = planRungs(info, opts.ladder?.length ? opts.ladder : DEFAULT_LADDER);

  await mkdir(outDir, { recursive: true });
  const hlsDir = path.join(outDir, "hls");
  await rm(hlsDir, { recursive: true, force: true });
  for (const r of rungs) await mkdir(path.join(hlsDir, r.name), { recursive: true });

  // Poster: 0 → 5 %.
  progress(0.01);
  await makePoster(input, info, path.join(outDir, "poster.jpg"), signal);
  progress(0.05);

  // Encode: 5 → 100 % of this function (main.ts scales the whole thing to 0–90 %).
  const args = hlsArgs(input, hlsDir, info, rungs, threads);
  try {
    await runFfmpeg(args, {
      signal,
      durationSeconds: info.durationSeconds,
      onProgress: (f) => progress(0.05 + f * 0.95),
    });
  } catch (err) {
    signal?.throwIfAborted();
    throw classifyFfmpegFailure(err, "Transcoding the video");
  }

  try {
    await finalizeHls(outDir, rungs);
  } catch (err) {
    // ffmpeg reported success but the output is not what the plan says: a
    // worker-side problem (or an ffmpeg behaviour change), so retryable.
    throw new JobError("Transcoding produced an incomplete stream.", {
      retryable: true,
      detail: err instanceof Error ? err.message : String(err),
      cause: err,
    });
  }

  return {
    durationSeconds: info.durationSeconds,
    width: info.width,
    height: info.height,
    rotation: info.rotation,
    hasAudio: info.audioIndex != null,
    poster: "poster.jpg",
    master: "hls/master.m3u8",
    renditions: rungs.map((r) => ({
      name: r.name,
      width: r.width,
      height: r.height,
      bandwidth: r.bandwidth,
      playlist: `hls/${r.name}/index.m3u8`,
    })),
    ffmpegArgs: args,
  };
}

export function roundDuration(seconds: number): number {
  return seconds > 0 ? Math.max(1, Math.round(seconds)) : 0;
}

/** The `result` body for POST /complete, with keys under `prefix` ("" in the CLI). */
export function videoJobResult(local: LocalVideoResult, prefix: string, derivedBytes: number): JobResult {
  return {
    durationSeconds: roundDuration(local.durationSeconds),
    width: local.width,
    height: local.height,
    posterKey: `${prefix}${local.poster}`,
    hlsMasterKey: `${prefix}${local.master}`,
    renditions: local.renditions.map((r) => ({
      name: r.name,
      width: r.width,
      height: r.height,
      bandwidth: r.bandwidth,
      playlistKey: `${prefix}${r.playlist}`,
    })),
    derivedBytes,
  };
}
