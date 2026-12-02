/** Shared types for the resumable upload manager. */

/**
 * File System Access permission methods. Chromium-only and absent from the
 * standard TS DOM lib, so they are declared here as optional — every call site
 * must handle them being undefined (Safari and Firefox).
 */
declare global {
  interface FileSystemHandle {
    queryPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
    requestPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
  }
  interface Window {
    showOpenFilePicker?: (options?: {
      multiple?: boolean;
      types?: { description?: string; accept: Record<string, string[]> }[];
    }) => Promise<FileSystemFileHandle[]>;
  }
  interface DataTransferItem {
    getAsFileSystemHandle?(): Promise<FileSystemHandle | null>;
  }
}

/**
 * - pending: waiting for the scheduler.
 * - active: a worker owns it (presigning, sending, or recording its ETag).
 * - retrying: a worker owns it and is sleeping through backoff. Distinct from
 *   pending so the scheduler never starts a second worker for the same part.
 */
export type PartStatus = "pending" | "active" | "retrying" | "done" | "error";

export type PartState = {
  n: number;
  size: number;
  /** Bytes sent so far for the in-flight attempt; reset on retry. */
  sent: number;
  etag?: string;
  status: PartStatus;
  attempt: number;
};

export type TaskStatus =
  | "queued"
  | "creating"
  | "uploading"
  | "paused"
  | "error"
  | "completing"
  | "done"
  | "aborted"
  /** The File is gone (page was reloaded) — it must be re-picked or re-opened. */
  | "needs-file";

export type UploadMeta = {
  /** LibraryItem.name: the filename-ish label every item has. */
  name: string;
  /** LibraryItem.title: the display title, shown in place of the name when set. */
  title?: string;
  description?: string;
  folderId: string | null;
  tagIds: string[];
  isPublic: boolean;
  isFree: boolean;
  priceCents: number | null;
  currency: string | null;
};

/** Identity of the picked file, used to validate a re-picked file on resume. */
export type FileFingerprint = {
  name: string;
  size: number;
  lastModified: number;
  type: string;
};

/**
 * Why a task cannot be acted on from this tab.
 * - uploading: another tab holds the session's lock and is sending its parts.
 * - open: another tab has the file and owns the task, but is not sending now.
 */
export type ElsewhereState = "uploading" | "open";

export type UploadTask = {
  /** Stable client id, survives reload. */
  id: string;
  /** Server session id; null until create resolves. */
  sessionId: string | null;
  key: string | null;
  file: File | null;
  fingerprint: FileFingerprint;
  /**
   * What the server is told the file is. The browser's label when it is
   * specific, otherwise inferred from the extension — see resolveUploadContentType.
   */
  contentType: string;
  partSize: number;
  parts: PartState[];
  status: TaskStatus;
  /** `expired`: the server session is gone; only Start over can help. */
  error?: { message: string; retryable: boolean; expired?: boolean };
  /** A neutral explanation for the row, not an error. */
  notice?: string;
  /**
   * A stored file handle can reopen the file without a picker (Chromium). The
   * Resume button asks for read permission, which needs a click.
   */
  canReopen?: boolean;
  /** Set while another tab owns this upload; this tab must not touch it. */
  elsewhere?: ElsewhereState;
  meta: UploadMeta;
  /** Item id once the upload has been committed. */
  itemId?: string;
  createdAt: number;
  /** Bytes/second, smoothed. Zero whenever the task is not uploading. */
  rate: number;
};

/** What is persisted to IndexedDB. The File itself cannot be serialized. */
export type PersistedSession = {
  id: string;
  sessionId: string | null;
  key: string | null;
  fingerprint: FileFingerprint;
  /** Absent on records written before the type was inferred client-side. */
  contentType?: string;
  partSize: number;
  totalParts: number;
  completedParts: { n: number; etag: string; size: number }[];
  meta: UploadMeta;
  /**
   * Chromium only. FileSystemFileHandle is structured-cloneable, so with the
   * user's permission the same file can be reattached after a reload without
   * a second file picker. Absent on Safari and Firefox.
   */
  handle?: FileSystemFileHandle;
  createdAt: number;
  updatedAt: number;
};

/** The library item the complete route returns, as JSON. */
export type CommittedItem = {
  id: string;
  folderId?: string | null;
  mediaKind?: string;
  processingStatus?: string;
} & Record<string, unknown>;

export type UploadSnapshot = {
  tasks: UploadTask[];
  /** Totals cover this tab's own tasks; ones another tab owns are left out. */
  totalBytes: number;
  sentBytes: number;
  activeCount: number;
  doneCount: number;
  /** Sum of the per-task rates of tasks that are uploading right now. */
  rate: number;
  /** Bytes still to send for tasks that are uploading right now — the ETA's numerator. */
  remainingActiveBytes: number;
  /** Failed, paused or waiting-for-a-file: work that will not finish on its own. */
  attentionCount: number;
};
