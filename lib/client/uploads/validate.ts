"use client";

import {
  EXTENSION_CONTENT_TYPES,
  LIBRARY_CONTENT_TYPES,
  MAX_LIBRARY_UPLOAD_BYTES,
  extensionOf,
  resolveUploadContentType,
} from "@/lib/media/upload-types";
import { formatBytes } from "@/lib/media/format";
import type { UploadTask } from "./types";

/**
 * Checks a file must pass before the uploader spends a network call on it.
 *
 * The server repeats every one of them; these exist so a bad file is refused
 * in the drop zone, with the reason, instead of becoming a failed row after it
 * has reserved quota and opened a multipart upload.
 */

export type PickedFile = { file: File; handle?: FileSystemFileHandle };
export type AcceptedFile = PickedFile & { contentType: string };
export type RejectedFile = { name: string; reason: string };

const MAX_GB = Math.floor(MAX_LIBRARY_UPLOAD_BYTES / 1024 ** 3);

const JUNK_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/**
 * Operating-system metadata that rides along when a folder is dragged in
 * (Finder's .DS_Store and ._ resource forks, Explorer's Thumbs.db and
 * desktop.ini). Nobody means to upload them, so they are dropped silently.
 */
export function isJunkFile(name: string): boolean {
  return JUNK_NAMES.has(name.toLowerCase()) || name.startsWith("._");
}

function unsupportedReason(name: string): string {
  const ext = extensionOf(name);
  return ext ? `.${ext} files can't be added to the library.` : "This file type can't be added to the library.";
}

/**
 * Split picked files into what can be queued and what cannot.
 *
 * `availableBytes` is the storage still free for new uploads; files are
 * counted against it in order, so a batch that fits one at a time but not
 * together is cut where it stops fitting rather than failing on the server.
 * Null skips the quota check.
 */
export function screenFiles(
  picked: PickedFile[],
  opts: { availableBytes?: number | null } = {}
): { accepted: AcceptedFile[]; rejected: RejectedFile[] } {
  const accepted: AcceptedFile[] = [];
  const rejected: RejectedFile[] = [];
  let room = opts.availableBytes ?? null;

  for (const p of picked) {
    const { file } = p;
    const contentType = resolveUploadContentType(file.name, file.type);
    if (!contentType) {
      rejected.push({ name: file.name, reason: unsupportedReason(file.name) });
      continue;
    }
    if (file.size === 0) {
      rejected.push({ name: file.name, reason: "The file is empty." });
      continue;
    }
    if (file.size > MAX_LIBRARY_UPLOAD_BYTES) {
      rejected.push({
        name: file.name,
        reason: `It is ${formatBytes(file.size)}; files must be ${MAX_GB} GB or smaller.`,
      });
      continue;
    }
    if (room != null && file.size > room) {
      rejected.push({
        name: file.name,
        reason:
          room > 0
            ? `Not enough storage left: it needs ${formatBytes(file.size)} and ${formatBytes(room)} is free.`
            : "Storage is full. Remove files or upgrade your plan.",
      });
      continue;
    }
    if (room != null) room -= file.size;
    accepted.push({ ...p, contentType });
  }
  return { accepted, rejected };
}

/**
 * Bytes already queued in this tab that the server has not reserved yet —
 * tasks still waiting for their session. The storage figures on the page
 * cannot include them, so the quota pre-check subtracts them itself.
 */
export function bytesAwaitingReservation(tasks: UploadTask[]): number {
  let n = 0;
  for (const t of tasks) {
    if (t.sessionId || t.elsewhere || t.status === "done" || t.status === "aborted") continue;
    n += t.fingerprint.size;
  }
  return n;
}

/**
 * `accept` for the file input. Types AND extensions: a type the operating
 * system does not recognise (.mkv, .srt on Windows) only matches by extension.
 */
export const ACCEPT_ATTRIBUTE = [
  ...Object.keys(LIBRARY_CONTENT_TYPES),
  ...Object.keys(EXTENSION_CONTENT_TYPES).map((ext) => `.${ext}`),
].join(",");

/** `types` for showOpenFilePicker, which wants each type mapped to its extensions. */
export const PICKER_TYPES: { description: string; accept: Record<string, string[]> }[] = [
  {
    description: "Library files",
    accept: Object.entries(EXTENSION_CONTENT_TYPES).reduce<Record<string, string[]>>((acc, [ext, type]) => {
      (acc[type] ??= []).push(`.${ext}`);
      return acc;
    }, {}),
  },
];
