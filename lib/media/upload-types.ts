/**
 * What the media library accepts, as plain data.
 *
 * Lives here rather than in lib/storage/s3.ts because that module reads server
 * env and pulls in the AWS SDK, so the browser could never import it — and the
 * uploader needs the same list to refuse a file BEFORE it reserves quota and
 * opens a multipart upload, not after. The server still enforces it.
 *
 * SVG remains excluded (stored-XSS vector — see the header of
 * lib/storage/s3.ts). Everything here is either a container the browser can
 * render, something the media worker transcodes, or an inert download.
 */

/** Content type -> the extension its storage key gets. */
export const LIBRARY_CONTENT_TYPES: Record<string, string> = {
  // Images
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/tiff": "tiff",
  "application/pdf": "pdf",
  // Audio
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/webm": "weba",
  // Video. Every video is transcoded to HLS after upload, so containers no
  // browser plays natively (mkv, avi, mpeg, wmv) are still worth accepting.
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "video/mpeg": "mpeg",
  "video/x-msvideo": "avi",
  "video/x-ms-wmv": "wmv",
  // Documents
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/epub+zip": "epub",
  "text/plain": "txt",
  "text/csv": "csv",
  // Subtitle sidecars for the video player.
  "text/vtt": "vtt",
  "application/x-subrip": "srt",
  // Archives
  "application/zip": "zip",
  "application/x-7z-compressed": "7z",
  "application/gzip": "gz",
  "application/x-tar": "tar",
};

/**
 * Extension -> content type, for files the browser hands over with no type or
 * a generic one. Windows and most Linux desktops report "" for .mkv and .srt,
 * and some browsers do the same for .mov and .vtt; without this those files
 * would be refused for a missing label rather than for what they are.
 */
export const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  heic: "image/heic",
  tif: "image/tiff",
  tiff: "image/tiff",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  weba: "audio/webm",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  qt: "video/quicktime",
  mkv: "video/x-matroska",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  txt: "text/plain",
  csv: "text/csv",
  vtt: "text/vtt",
  srt: "application/x-subrip",
  zip: "application/zip",
  "7z": "application/x-7z-compressed",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
};

/**
 * Spellings browsers and operating systems use for types the list above names
 * differently. Chrome on Windows labels every .zip "application/x-zip-compressed",
 * for one — refusing that would refuse every zip a Windows user picks.
 */
const CONTENT_TYPE_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "audio/mp3": "audio/mpeg",
  "audio/x-mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-aac": "audio/aac",
  "audio/x-flac": "audio/flac",
  "video/x-m4v": "video/mp4",
  "video/avi": "video/x-msvideo",
  "video/msvideo": "video/x-msvideo",
  "application/x-zip-compressed": "application/zip",
  "application/x-zip": "application/zip",
  "application/x-gzip": "application/gzip",
};

/** Labels that say "some bytes" and nothing about what the file is. */
const GENERIC_CONTENT_TYPES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/unknown",
  "application/x-unknown",
]);

/** 2 GB. Mirrors MAX_ASSET_BYTES.library in lib/storage/s3.ts, which the server enforces. */
export const MAX_LIBRARY_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function normalise(contentType: string): string {
  const ct = contentType.toLowerCase().split(";")[0].trim();
  return CONTENT_TYPE_ALIASES[ct] ?? ct;
}

/**
 * The content type to upload a file as, or null when the library cannot take
 * it. The browser's own label wins when it is specific and allowed; otherwise
 * the extension decides. "text/plain" also yields to the extension, because
 * that is how several systems label .srt and .csv files.
 */
export function resolveUploadContentType(name: string, reportedType: string): string | null {
  const reported = normalise(reportedType);
  const byExtension = EXTENSION_CONTENT_TYPES[extensionOf(name)] ?? null;
  if (!GENERIC_CONTENT_TYPES.has(reported) && reported in LIBRARY_CONTENT_TYPES) {
    if (reported === "text/plain" && byExtension) return byExtension;
    return reported;
  }
  return byExtension;
}

/**
 * Video containers most browsers cannot play as-is. They upload fine and are
 * transcoded to HLS afterwards; the uploader says so rather than letting the
 * admin wonder whether the file will work.
 */
const NEEDS_TRANSCODE = new Set([
  "video/x-matroska",
  "video/x-msvideo",
  "video/mpeg",
  "video/x-ms-wmv",
  "video/quicktime",
]);

export function needsTranscodeForPlayback(contentType: string): boolean {
  return NEEDS_TRANSCODE.has(normalise(contentType));
}
