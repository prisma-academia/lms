import { posix } from "node:path";

/**
 * HLS playlist rewriting for private storage.
 *
 * The worker writes playlists whose URIs are relative to the playlist itself
 * (docs/media-pipeline.md). None of those objects is publicly readable, so the
 * stream route serves playlists through the app and rewrites every URI:
 *
 *  - in a MASTER playlist, variant / rendition playlist URIs become sibling
 *    stream-route URLs (which carry the playback token), because those
 *    playlists must be rewritten too;
 *  - in a MEDIA playlist, segment and init-section URIs become short-lived
 *    presigned GETs straight to storage, so video bytes never pass through
 *    the app.
 *
 * Pure (no I/O): the route collects the keys, presigns them, and hands the
 * map back. Covered by scripts/verify-hls-rewrite.ts.
 */

const URI_ATTR = /URI="([^"]*)"/g;

/** Tags whose URI attribute points at another PLAYLIST (master only). */
const PLAYLIST_URI_TAGS = ["#EXT-X-MEDIA:", "#EXT-X-I-FRAME-STREAM-INF:"];
/** Tags whose URI attribute points at a SEGMENT-like object (media playlists). */
const OBJECT_URI_TAGS = ["#EXT-X-MAP:", "#EXT-X-PART:", "#EXT-X-PRELOAD-HINT:"];

function lines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

export function isMasterPlaylist(text: string): boolean {
  return /^#EXT-X-STREAM-INF:/m.test(text);
}

/**
 * Resolve a URI found in the playlist at `playlistKey` to a storage key.
 * Null for anything that is not a plain relative path inside `rootDir`:
 * absolute URLs, root-relative paths and `..` escapes are refused, so a
 * playlist can never be used to sign an object outside its item's folder.
 */
export function resolvePlaylistUri(playlistKey: string, uri: string, rootDir: string): string | null {
  const raw = uri.trim().split(/[?#]/)[0];
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(playlistKey), decoded));
  const root = rootDir.endsWith("/") ? rootDir : `${rootDir}/`;
  return resolved.startsWith(root) ? resolved : null;
}

/** Path of `key` relative to `rootDir`, for building stream-route URLs. */
export function relativeToRoot(key: string, rootDir: string): string {
  const root = rootDir.endsWith("/") ? rootDir : `${rootDir}/`;
  return key.startsWith(root) ? key.slice(root.length) : key;
}

/**
 * Rewrite a master playlist. `playlistUrl(relPath)` builds the stream-route
 * URL for a playlist at `relPath` under the item's HLS folder. URIs that do
 * not resolve inside the folder are dropped with their STREAM-INF line —
 * a broken variant is better omitted than served.
 */
export function rewriteMasterPlaylist(
  text: string,
  masterKey: string,
  playlistUrl: (relPath: string) => string
): string {
  const rootDir = posix.dirname(masterKey);
  const src = lines(text);
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    const trimmed = line.trim();

    if (PLAYLIST_URI_TAGS.some((t) => trimmed.startsWith(t))) {
      out.push(
        line.replace(URI_ATTR, (_m, uri: string) => {
          const key = resolvePlaylistUri(masterKey, uri, rootDir);
          return key ? `URI="${playlistUrl(relativeToRoot(key, rootDir))}"` : `URI=""`;
        })
      );
      continue;
    }

    if (trimmed.startsWith("#EXT-X-STREAM-INF:")) {
      // The variant URI is the next non-empty, non-comment line.
      let j = i + 1;
      while (j < src.length && (src[j].trim() === "" || src[j].trim().startsWith("#"))) j++;
      const uri = j < src.length ? src[j].trim() : "";
      const key = uri ? resolvePlaylistUri(masterKey, uri, rootDir) : null;
      if (!key) {
        i = j; // skip the tag and its URI
        continue;
      }
      out.push(line);
      for (let k = i + 1; k < j; k++) out.push(src[k]);
      out.push(playlistUrl(relativeToRoot(key, rootDir)));
      i = j;
      continue;
    }

    if (trimmed !== "" && !trimmed.startsWith("#")) {
      // A bare URI not introduced by STREAM-INF has no meaning in a master.
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Every storage key a media playlist references (segments, init sections). */
export function mediaPlaylistKeys(text: string, playlistKey: string, rootDir: string): string[] {
  const keys = new Set<string>();
  for (const line of lines(text)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) {
      if (OBJECT_URI_TAGS.some((t) => trimmed.startsWith(t))) {
        for (const m of trimmed.matchAll(URI_ATTR)) {
          const key = resolvePlaylistUri(playlistKey, m[1], rootDir);
          if (key) keys.add(key);
        }
      }
      continue;
    }
    const key = resolvePlaylistUri(playlistKey, trimmed, rootDir);
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * Rewrite a media playlist using presigned URLs from `signed` (key → URL).
 * A segment whose key was not signed is dropped together with its EXTINF —
 * players skip a missing segment far more gracefully than a 403.
 */
export function rewriteMediaPlaylist(
  text: string,
  playlistKey: string,
  rootDir: string,
  signed: ReadonlyMap<string, string>
): string {
  const out: string[] = [];
  let pendingInf: string[] = [];
  for (const line of lines(text)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      if (OBJECT_URI_TAGS.some((t) => trimmed.startsWith(t))) {
        out.push(
          line.replace(URI_ATTR, (_m, uri: string) => {
            const key = resolvePlaylistUri(playlistKey, uri, rootDir);
            const url = key ? signed.get(key) : undefined;
            return `URI="${url ?? ""}"`;
          })
        );
        continue;
      }
      // Per-segment tags wait for their URI so they can be dropped together.
      if (trimmed.startsWith("#EXTINF:") || trimmed.startsWith("#EXT-X-BYTERANGE:")) {
        pendingInf.push(line);
        continue;
      }
      out.push(line);
      continue;
    }
    if (trimmed === "") {
      if (pendingInf.length === 0) out.push(line);
      continue;
    }
    const key = resolvePlaylistUri(playlistKey, trimmed, rootDir);
    const url = key ? signed.get(key) : undefined;
    if (url) {
      out.push(...pendingInf, url);
    }
    pendingInf = [];
  }
  return out.join("\n");
}
