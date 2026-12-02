/**
 * One JSON object per line, so any log shipper can parse it without config:
 *   {"time":"…","level":"info","msg":"job_claimed","jobId":"…",…}
 *
 * Logs go to stdout for the worker. The CLI points them at stderr so its
 * stdout carries nothing but the result JSON.
 */

type Level = "debug" | "info" | "warn" | "error";

let stream: NodeJS.WritableStream = process.stdout;
const debugEnabled = process.env.LOG_LEVEL === "debug";

export function logToStderr(): void {
  stream = process.stderr;
}

function serialize(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    const out: Record<string, unknown> = { name: value.name, message: value.message };
    const code = (value as { code?: unknown }).code;
    if (code != null) out.code = code;
    const status = (value as { status?: unknown }).status;
    if (status !== undefined) out.status = status;
    const retryable = (value as { retryable?: unknown }).retryable;
    if (retryable !== undefined) out.retryable = retryable;
    if (value.cause instanceof Error) out.cause = { name: value.cause.name, message: value.cause.message };
    return out;
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (level === "debug" && !debugEnabled) return;
  let line: string;
  try {
    line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }, serialize);
  } catch {
    line = JSON.stringify({ time: new Date().toISOString(), level, msg, note: "fields_not_serializable" });
  }
  stream.write(`${line}\n`);
}
