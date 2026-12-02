import { hostname } from "node:os";

/**
 * Worker configuration, read once at startup and validated by hand (the only
 * runtime dependency is the S3 client). Anything wrong is reported together,
 * and the process exits before it claims a job it could not finish.
 */
export type Config = {
  appUrl: string;
  token: string;
  s3: {
    endpoint: string | undefined;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  };
  concurrency: number;
  workDir: string;
  pollMs: number;
  workerId: string;
  ffmpegThreads: number;
};

export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`Invalid media-worker configuration:\n  - ${problems.join("\n  - ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

type Source = Record<string, string | undefined>;

function str(src: Source, name: string): string | undefined {
  const v = src[name]?.trim();
  return v ? v : undefined;
}

function bool(src: Source, name: string, fallback: boolean, problems: string[]): boolean {
  const v = str(src, name);
  if (v === undefined) return fallback;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  problems.push(`${name} must be true or false (got "${v}")`);
  return fallback;
}

function int(src: Source, name: string, fallback: number, min: number, max: number, problems: string[]): number {
  const v = str(src, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${name} must be an integer between ${min} and ${max} (got "${v}")`);
    return fallback;
  }
  return n;
}

/** FFMPEG_THREADS alone, for the CLI (which needs no app or S3 settings). */
export function ffmpegThreadsFrom(src: Source = process.env): number {
  const problems: string[] = [];
  const n = int(src, "FFMPEG_THREADS", 0, 0, 256, problems);
  if (problems.length) throw new ConfigError(problems);
  return n;
}

export function loadConfig(src: Source = process.env): Config {
  const problems: string[] = [];

  const appUrlRaw = str(src, "APP_URL");
  let appUrl = "";
  if (!appUrlRaw) {
    problems.push("APP_URL is required (the LMS base URL, e.g. https://lms.example.com)");
  } else {
    try {
      const u = new URL(appUrlRaw);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("protocol");
      appUrl = appUrlRaw.replace(/\/+$/, "");
    } catch {
      problems.push(`APP_URL must be an http(s) URL (got "${appUrlRaw}")`);
    }
  }

  const token = str(src, "MEDIA_WORKER_TOKEN") ?? "";
  if (!token) problems.push("MEDIA_WORKER_TOKEN is required (the same value the app has)");
  else if (token.length < 24) problems.push("MEDIA_WORKER_TOKEN must be at least 24 characters");

  const endpoint = str(src, "S3_ENDPOINT");
  if (endpoint) {
    try {
      new URL(endpoint);
    } catch {
      problems.push(`S3_ENDPOINT must be a URL (got "${endpoint}")`);
    }
  }
  const bucket = str(src, "S3_BUCKET") ?? "";
  const accessKeyId = str(src, "S3_ACCESS_KEY_ID") ?? "";
  const secretAccessKey = str(src, "S3_SECRET_ACCESS_KEY") ?? "";
  if (!bucket) problems.push("S3_BUCKET is required");
  if (!accessKeyId) problems.push("S3_ACCESS_KEY_ID is required");
  if (!secretAccessKey) problems.push("S3_SECRET_ACCESS_KEY is required");
  // Same rule as the app: path-style by default whenever a custom endpoint
  // (MinIO and friends) is set, virtual-hosted style for AWS itself.
  const forcePathStyle = bool(src, "S3_FORCE_PATH_STYLE", Boolean(endpoint), problems);

  const concurrency = int(src, "WORKER_CONCURRENCY", 1, 1, 16, problems);
  const pollMs = int(src, "POLL_MS", 5000, 250, 600_000, problems);
  const ffmpegThreads = int(src, "FFMPEG_THREADS", 0, 0, 256, problems);
  const workDir = str(src, "WORK_DIR") ?? "/tmp/media";

  const workerId = str(src, "WORKER_ID") ?? `${hostname()}-${process.pid}`;
  if (workerId.length > 200) problems.push("WORKER_ID must be at most 200 characters");

  if (problems.length) throw new ConfigError(problems);

  return {
    appUrl,
    token,
    s3: {
      endpoint,
      region: str(src, "S3_REGION") ?? "us-east-1",
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle,
    },
    concurrency,
    workDir,
    pollMs,
    workerId,
    ffmpegThreads,
  };
}
