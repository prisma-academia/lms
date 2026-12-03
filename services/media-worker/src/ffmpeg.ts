import { spawn } from "node:child_process";
import { inputError, JobError } from "./errors.ts";

/**
 * Thin wrappers over the ffmpeg/ffprobe binaries from the image (Debian's
 * package). Nothing here knows about jobs, S3 or the app.
 */

export const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
export const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

/**
 * Input options that confine ffmpeg/ffprobe to the local file it was given.
 *
 * Every input this worker opens is a file in its work directory (the source,
 * downloaded from S3 beforehand). Without a whitelist, a file that is really a
 * playlist (HLS, concat, ffconcat, SDP…) makes the demuxer open whatever URLs it
 * names: http(s), tcp, udp, rtp, ftp, data:… — an SSRF from inside the
 * deployment network, triggered by an upload. Nested opens inherit the input's
 * whitelist, so "file" alone shuts all of that off. Output (the HLS segments
 * and playlists, stdout for audio peaks, `-progress pipe:1`) is opened by the
 * muxer/CLI, not the demuxer, and is not affected.
 */
export const INPUT_PROTOCOL_WHITELIST = "file";

/** `-protocol_whitelist file -i <input>`: the only way this module lets an input be named. */
export function inputArgs(input: string): string[] {
  return ["-protocol_whitelist", INPUT_PROTOCOL_WHITELIST, "-i", input];
}

/**
 * Refuse to start ffmpeg/ffprobe with an input that is not preceded by the
 * whitelist, so a future call site cannot forget it.
 */
export function assertInputsConfined(args: string[]): void {
  args.forEach((a, i) => {
    if (a !== "-i") return;
    let ok = false;
    for (let j = i - 1; j >= 1; j--) {
      if (args[j] === "-i") break; // previous input's options end here
      if (args[j - 1] === "-protocol_whitelist" && args[j] === INPUT_PROTOCOL_WHITELIST) {
        ok = true;
        break;
      }
    }
    if (!ok) throw new Error(`ffmpeg input "${args[i + 1] ?? ""}" has no -protocol_whitelist ${INPUT_PROTOCOL_WHITELIST}`);
  });
}

/** How much of stderr to keep for error messages. ffmpeg puts the cause last. */
const STDERR_TAIL_BYTES = 4096;

export class ProcessFailedError extends Error {
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;

  constructor(command: string, exitCode: number | null, signal: NodeJS.Signals | null, stderrTail: string) {
    const how = signal ? `was killed by ${signal}` : `exited with code ${exitCode}`;
    super(`${command} ${how}: ${lastLines(stderrTail, 3)}`);
    this.name = "ProcessFailedError";
    this.command = command;
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderrTail = stderrTail;
  }
}

export function lastLines(text: string, n: number): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-n)
    .join(" | ");
}

type RunOptions = {
  signal?: AbortSignal;
  /** Every stdout chunk, as it arrives. When absent, stdout is collected and returned. */
  onStdout?: (chunk: Buffer) => void;
};

/**
 * Spawn `cmd` and wait for it. An aborted signal SIGKILLs the process and the
 * promise rejects with the signal's reason (an AbortError), never with a
 * ProcessFailedError, so callers can tell "we stopped it" from "it failed".
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<{ stdout: string; stderrTail: string }> {
  const { signal, onStdout } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    if (cmd === FFMPEG || cmd === FFPROBE) {
      try {
        assertInputsConfined(args);
      } catch (err) {
        reject(err);
        return;
      }
    }

    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    let stderr = "";
    let settled = false;

    const onAbort = () => {
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (onStdout) {
        try {
          onStdout(chunk);
        } catch (err) {
          child.kill("SIGKILL");
          finish(() => reject(err));
        }
      } else {
        out.push(chunk);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > STDERR_TAIL_BYTES * 2) stderr = stderr.slice(-STDERR_TAIL_BYTES);
    });

    child.on("error", (err) => {
      // ENOENT here means the binary is missing: a broken image, not a bad input.
      finish(() => reject(new JobError(`Could not start ${cmd}`, { retryable: true, detail: err.message, cause: err })));
    });

    child.on("close", (code, sig) => {
      const tail = stderr.slice(-STDERR_TAIL_BYTES);
      finish(() => {
        if (signal?.aborted) reject(signal.reason);
        else if (code === 0) resolve({ stdout: Buffer.concat(out).toString("utf8"), stderrTail: tail });
        else reject(new ProcessFailedError(cmd, code, sig, tail));
      });
    });
  });
}

// ---------------------------------------------------------------------------
// ffprobe
// ---------------------------------------------------------------------------

export type ProbeStream = {
  index: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  sample_aspect_ratio?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  channels?: number;
  sample_rate?: string;
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
  side_data_list?: { side_data_type?: string; rotation?: number }[];
};

export type ProbeResult = {
  streams: ProbeStream[];
  format: { duration?: string; format_name?: string; size?: string; bit_rate?: string };
};

/**
 * ffprobe the file. A file ffprobe cannot open is an input problem, so that
 * becomes a non-retryable error; failing to start ffprobe at all is not.
 */
export async function ffprobe(input: string, signal?: AbortSignal): Promise<ProbeResult> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      FFPROBE,
      ["-v", "error", "-hide_banner", "-print_format", "json", "-show_format", "-show_streams", ...inputArgs(input)],
      { signal }
    ));
  } catch (err) {
    if (err instanceof ProcessFailedError) {
      if (err.signal) throw new JobError("Reading the file was interrupted.", { retryable: true, detail: err.message });
      throw inputError("The file could not be read as audio or video. It may be damaged or in an unsupported format.", err.stderrTail);
    }
    throw err;
  }
  let parsed: Partial<ProbeResult>;
  try {
    parsed = JSON.parse(stdout) as Partial<ProbeResult>;
  } catch {
    throw inputError("The file could not be read as audio or video.", stdout.slice(0, 500));
  }
  return { streams: Array.isArray(parsed.streams) ? parsed.streams : [], format: parsed.format ?? {} };
}

/** A positive finite number from ffprobe's string fields, else null. */
export function positive(v: string | number | undefined | null): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number.parseFloat(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "30000/1001" → 29.97; "0/0" → null. */
export function ratio(v: string | undefined): number | null {
  if (!v) return null;
  const [a, b] = v.split(/[/:]/).map(Number);
  if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  return a / b;
}

// ---------------------------------------------------------------------------
// ffmpeg with progress
// ---------------------------------------------------------------------------

export type FfmpegOptions = {
  signal?: AbortSignal;
  /** Total media duration; progress is reported against it. */
  durationSeconds?: number;
  /** 0..1, called whenever the position advances. */
  onProgress?: (fraction: number) => void;
};

/**
 * Run ffmpeg with `-progress pipe:1 -nostats` and translate `out_time_us` into
 * a 0..1 fraction. (`out_time_ms` is read as a fallback: despite its name
 * ffmpeg prints microseconds there too.)
 */
export async function runFfmpeg(args: string[], opts: FfmpegOptions = {}): Promise<void> {
  const { signal, durationSeconds, onProgress } = opts;
  const full = ["-hide_banner", "-nostdin", "-y", "-loglevel", "warning", "-progress", "pipe:1", "-nostats", ...args];

  let buffered = "";
  let last = -1;
  const report = (us: number) => {
    if (!onProgress || !durationSeconds || durationSeconds <= 0 || !Number.isFinite(us) || us < 0) return;
    const f = Math.max(0, Math.min(1, us / 1e6 / durationSeconds));
    if (f > last) {
      last = f;
      onProgress(f);
    }
  };

  await run(FFMPEG, full, {
    signal,
    onStdout: (chunk) => {
      buffered += chunk.toString("utf8");
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        const eq = line.indexOf("=");
        if (eq < 0) continue;
        const key = line.slice(0, eq);
        if (key === "out_time_us" || key === "out_time_ms") report(Number(line.slice(eq + 1)));
      }
    },
  });
  onProgress?.(1);
}

/** Display rotation in degrees (0, 90, 180, 270) from the display matrix or the legacy rotate tag. */
export function rotationOf(stream: ProbeStream): number {
  let deg = 0;
  const matrix = stream.side_data_list?.find((s) => /display ?matrix/i.test(s.side_data_type ?? ""));
  if (matrix && typeof matrix.rotation === "number" && Number.isFinite(matrix.rotation)) {
    deg = matrix.rotation;
  } else if (stream.tags?.rotate) {
    const n = Number.parseFloat(stream.tags.rotate);
    if (Number.isFinite(n)) deg = n;
  }
  const r = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  return r;
}

/**
 * Turn an ffmpeg failure into what the app is told. A process killed by a
 * signal we did not send (the kernel's OOM killer) or a full disk is the
 * worker's problem and retryable; anything else on a file that probed fine is
 * the file's problem.
 */
export function classifyFfmpegFailure(err: unknown, what: string): unknown {
  if (!(err instanceof ProcessFailedError)) return err;
  const tail = err.stderrTail;
  if (/no space left on device|ENOSPC|disk quota exceeded/i.test(tail)) {
    return new JobError("The worker ran out of disk space.", { retryable: true, detail: err.message });
  }
  if (err.signal || /cannot allocate memory|ENOMEM|out of memory/i.test(tail)) {
    return new JobError(`${what} was interrupted (the worker may be out of memory).`, { retryable: true, detail: err.message });
  }
  return inputError(`${what} failed. The file may be damaged or use an unsupported codec.`, tail);
}
