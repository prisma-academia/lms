/**
 * Shared by verify-portal-sso.ts and verify-managed-account.ts: plain HTTP
 * against a running dev server, with a Host header (Node's fetch drops a
 * custom Host, so requests would silently hit the apex) and a tiny cookie jar.
 * Also builds a throwaway academy with a portal SSO connection, and tears it
 * down again.
 */
import http from "node:http";
import { randomBytes } from "node:crypto";

export type Res = { status: number; headers: http.IncomingHttpHeaders; body: string; location: string | null; setCookies: string[] };

export class Browser {
  cookies = new Map<string, string>();
  constructor(
    private server: URL,
    public host: string
  ) {}

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(method: string, path: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<Res> {
    const res = await new Promise<Res>((resolve, reject) => {
      const req = http.request(
        {
          hostname: this.server.hostname,
          port: this.server.port,
          path,
          method,
          headers: {
            host: this.host,
            ...(this.cookies.size ? { cookie: this.cookieHeader() } : {}),
            ...(opts.body !== undefined ? { "content-length": Buffer.byteLength(opts.body).toString() } : {}),
            ...(opts.headers ?? {}),
          },
        },
        (r) => {
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () => {
            const setCookies = ([] as string[]).concat(r.headers["set-cookie"] ?? []);
            resolve({
              status: r.statusCode ?? 0,
              headers: r.headers,
              body: Buffer.concat(chunks).toString("utf8"),
              location: (r.headers.location as string | undefined) ?? null,
              setCookies,
            });
          });
        }
      );
      req.on("error", reject);
      req.setTimeout(180_000, () => req.destroy(new Error(`timeout ${method} ${path}`)));
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
    for (const c of res.setCookies) {
      const [pair, ...attrs] = c.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /max-age=0/i.test(a.trim())) || value === "";
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  get(path: string, headers?: Record<string, string>) {
    return this.request("GET", path, { headers });
  }

  /** JSON POST/PATCH with the double-submit CSRF token the app expects. */
  async json(method: "POST" | "PATCH", path: string, body: unknown): Promise<Res & { json: { data?: unknown; error?: { code?: string; message?: string } | null } }> {
    if (!this.cookies.get("mt-csrf")) await this.get("/api/auth/csrf");
    const res = await this.request(method, path, {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-csrf-token": this.cookies.get("mt-csrf") ?? "" },
    });
    let json = {};
    try {
      json = JSON.parse(res.body);
    } catch {
      json = {};
    }
    return { ...res, json };
  }
}

export function serverFromArgs(): URL | null {
  const i = process.argv.indexOf("--server");
  if (i === -1) return null;
  return new URL(process.argv[i + 1] ?? "http://127.0.0.1:3012");
}

export const tag = () => randomBytes(4).toString("hex");

/** Seconds since the epoch. */
export const nowSec = () => Math.floor(Date.now() / 1000);
