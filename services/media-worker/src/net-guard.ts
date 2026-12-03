import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";

/**
 * SSRF guard for INGEST_URL (docs/media-pipeline.md): the worker fetches a URL
 * an academy typed in, from inside the deployment network, so it must never be
 * pointed at the app, the bucket, the cloud metadata service or anything else
 * that is not on the public internet.
 *
 *  - http and https only, no credentials in the URL, no "localhost"-style names;
 *  - every address a name resolves to is checked (IPv4 and IPv6, including
 *    IPv4-mapped / NAT64 / 6to4 forms that embed an IPv4 address);
 *  - `guardedLookup` is passed to http.request as its `lookup`, so the socket
 *    connects to exactly the address that was vetted: a DNS answer that changes
 *    between the check and the connect (rebinding) is not possible.
 *
 * Self-contained (node: imports only) so the app's verify script can unit-test
 * it without loading the rest of the worker.
 */

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

// Two lists: a BlockList also matches an IPv4 address against IPv6 rules via
// its mapped form, so "::ffff:0:0/96" in a shared list would block all of IPv4.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();

const V4_RANGES: [string, number][] = [
  ["0.0.0.0", 8], // "this" network, incl. 0.0.0.0 unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. 169.254.169.254 metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];
const V6_RANGES: [string, number][] = [
  ["::", 96], // unspecified (::), loopback (::1), IPv4-compatible (deprecated)
  // IPv4-mapped (::ffff:0:0/96) is not listed: isBlockedIp judges it by its IPv4 part.
  ["64:ff9b::", 96], // NAT64 (embeds IPv4)
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (embeds IPv4)
  ["fc00::", 7], // unique local (incl. fd00:ec2::254 metadata)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];
for (const [net, prefix] of V4_RANGES) BLOCKED_V4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of V6_RANGES) BLOCKED_V6.addSubnet(net, prefix, "ipv6");

/** The IPv4 address inside an IPv4-mapped IPv6 address (::ffff:a.b.c.d or ::ffff:xxxx:xxxx), else null. */
function mappedV4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && isIP(dotted[1] ?? "") === 4) return dotted[1] ?? null;
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1] ?? "0", 16);
    const lo = parseInt(hex[2] ?? "0", 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/**
 * True when `ip` is anywhere the worker must not connect to: loopback, private,
 * link-local, CGNAT, multicast, unspecified, reserved or documentation space,
 * in IPv4 or IPv6 (an IPv4-mapped IPv6 address is judged by its IPv4 part).
 * Anything that is not an IP literal at all is blocked too.
 */
export function isBlockedIp(ip: string): boolean {
  const clean = (ip.replace(/^\[|\]$/g, "").split("%")[0] ?? "").trim();
  const family = isIP(clean);
  if (family === 4) return BLOCKED_V4.check(clean, "ipv4");
  if (family === 6) {
    const v4 = mappedV4(clean);
    if (v4 !== null) return isBlockedIp(v4);
    return BLOCKED_V6.check(clean, "ipv6");
  }
  return true;
}

const LOCAL_NAMES = /^(localhost|localhost\.localdomain|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i;

/**
 * Parse and check a URL's shape (no DNS): http(s), no credentials, a host that
 * is not a local name and, when it is an IP literal, a public one.
 */
export function checkUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedUrlError("The media link is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedUrlError("Only http:// and https:// media links can be imported.");
  }
  if (url.username || url.password) {
    throw new BlockedUrlError("Media links with a username or password are not allowed.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) throw new BlockedUrlError("The media link has no host.");
  if (LOCAL_NAMES.test(host)) throw new BlockedUrlError("The media link points to a private network.");
  if (isIP(host) && isBlockedIp(host)) throw new BlockedUrlError("The media link points to a private or reserved address.");
  return url;
}

type LookupAddress = { address: string; family: number };
type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** Injected in tests; the real one is dns.lookup. */
export type Resolve = (hostname: string, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

const systemResolve: Resolve = (hostname, cb) => dnsLookup(hostname, { all: true, verbatim: true }, cb);

function blockedError(hostname: string): NodeJS.ErrnoException {
  const err = new BlockedUrlError(`${hostname} resolves to a private or reserved address.`) as BlockedUrlError &
    NodeJS.ErrnoException;
  err.code = "EBLOCKEDADDRESS";
  return err;
}

/**
 * A `lookup` for http.request / net.connect: resolves the name, refuses it if
 * ANY address is blocked, and hands the socket only vetted addresses. Handles
 * both call shapes (net asks for `all: true` when autoSelectFamily is on).
 */
export function makeGuardedLookup(resolve: Resolve = systemResolve) {
  return function guardedLookup(hostname: string, options: unknown, callback?: LookupCallback): void {
    const cb = (typeof options === "function" ? options : callback) as LookupCallback;
    const opts = (typeof options === "object" && options !== null ? options : {}) as { all?: boolean; family?: number };
    resolve(hostname, (err, addresses) => {
      if (err) return cb(err, opts.all ? [] : "", undefined);
      const list = addresses.filter((a) => !opts.family || opts.family === 0 || a.family === opts.family);
      if (addresses.length === 0 || list.length === 0) {
        const e = new Error(`Could not resolve ${hostname}.`) as NodeJS.ErrnoException;
        e.code = "ENOTFOUND";
        return cb(e, opts.all ? [] : "", undefined);
      }
      if (addresses.some((a) => isBlockedIp(a.address))) return cb(blockedError(hostname), opts.all ? [] : "", undefined);
      if (opts.all) return cb(null, list);
      const first = list[0] as LookupAddress;
      cb(null, first.address, first.family);
    });
  };
}

export const guardedLookup = makeGuardedLookup();
