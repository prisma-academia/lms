"use client";

import { apiGet, apiPost, apiPut, apiDelete } from "@/lib/client/api";
import { resolveUploadContentType } from "@/lib/media/upload-types";
import { putPart } from "./xhr-part";
import { isRetryableStatus, delayFor, sleep, MAX_ATTEMPTS } from "./backoff";
import { mergeSession, getSession, deleteSession, listSessions, pruneSessions } from "./idb";
import type {
  CommittedItem,
  ElsewhereState,
  FileFingerprint,
  PartState,
  PersistedSession,
  UploadMeta,
  UploadSnapshot,
  UploadTask,
} from "./types";

/**
 * Resumable upload manager.
 *
 * Concurrency uses two limits. The global part cap matters more than the
 * per-file one: six files each running four parts saturates the uplink and
 * makes every file crawl, so parts are pulled round-robin across active files
 * and every file visibly progresses.
 */
const MAX_ACTIVE_FILES = 3;
const MAX_ACTIVE_PARTS = 4;
/** Presign several parts per round trip rather than one at a time. */
const PRESIGN_WINDOW = 8;

/**
 * Statuses meaning the server-side session is gone for good: not found,
 * closed, or expired. Retrying any of them can only fail the same way, so they
 * end the upload with a way to start over instead of a Retry that loops.
 */
const SESSION_GONE = new Set([404, 409, 410]);
const EXPIRED_MESSAGE = "This upload expired — start it again.";
const QUEUED_BEFORE_RELOAD = "Queued before the page reloaded — choose the file again.";

/**
 * Per-task speed is an exponentially weighted average with a ~5 s time
 * constant: steady enough that the ETA does not jump with every progress
 * event, quick enough to follow a real change in the connection.
 */
const RATE_TAU_MS = 5_000;
/** Samples closer together than this are folded into the next one. */
const RATE_MIN_SAMPLE_MS = 250;
/** While anything uploads, re-sample at least this often so a stall decays the rate. */
const TICK_MS = 1_000;
const ELSEWHERE_POLL_MS = 3_000;

/**
 * Web Locks keep two tabs from driving one upload. The session lock is held
 * while a tab sends a session's parts. The task lock is held for as long as a
 * tab has the file in memory, so another tab can tell "queued over there"
 * apart from "left behind by a reload".
 */
const SESSION_LOCK = "lms-upload:";
const TASK_LOCK = "lms-upload-task:";

const EMPTY_META: UploadMeta = {
  name: "",
  folderId: null,
  tagIds: [],
  isPublic: false,
  isFree: true,
  priceCents: null,
  currency: null,
};

const EMPTY_SNAPSHOT: UploadSnapshot = {
  tasks: [],
  totalBytes: 0,
  sentBytes: 0,
  activeCount: 0,
  doneCount: 0,
  rate: 0,
  remainingActiveBytes: 0,
  attentionCount: 0,
};

/** A session as the uploads API reports it. */
type ServerSession = {
  id: string;
  status?: string;
  key?: string;
  partSizeBytes: number;
  totalParts: number;
  parts: { partNumber: number; etag: string; sizeBytes: number }[];
};

type CreateResult = { ok: true } | { ok: false; message: string; retryable: boolean };

/** A file the drop zone has already screened. */
export type NewUpload = { file: File; contentType?: string; handle?: FileSystemFileHandle };

function fingerprint(file: File): FileFingerprint {
  return { name: file.name, size: file.size, lastModified: file.lastModified, type: file.type };
}

function uid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `u_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function isAbort(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === "AbortError";
}

function sentOf(t: UploadTask): number {
  return t.parts.reduce((n, p) => n + (p.status === "done" ? p.size : p.sent), 0);
}

function lockManager(): LockManager | null {
  return typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null;
}

function contentTypeFor(fp: FileFingerprint): string {
  return resolveUploadContentType(fp.name, fp.type) ?? (fp.type || "application/octet-stream");
}

function partsFromServer(parts: ServerSession["parts"]): Map<number, { etag: string; size: number }> {
  return new Map(parts.map((p) => [p.partNumber, { etag: p.etag, size: p.sizeBytes }]));
}

/** A session's part layout for a file of `size` bytes, with the given parts done. */
function layoutParts(
  size: number,
  partSize: number,
  totalParts: number,
  done: Map<number, { etag: string; size: number }>
): PartState[] {
  return Array.from({ length: totalParts }, (_, i) => {
    const n = i + 1;
    const d = done.get(n);
    if (d) return { n, size: d.size, sent: d.size, etag: d.etag, status: "done" as const, attempt: 0 };
    const start = (n - 1) * partSize;
    const end = Math.min(size, start + partSize);
    return { n, size: Math.max(0, end - start), sent: 0, status: "pending" as const, attempt: 0 };
  });
}

/** Parts a run was working on go back to the queue; S3 has no partial part to resume. */
function resetInFlight(parts: PartState[]): PartState[] {
  return parts.map((p) =>
    p.status === "active" || p.status === "retrying" ? { ...p, status: "pending" as const, sent: 0 } : p
  );
}

function elsewhereOf(held: Set<string>, id: string, sessionId: string | null): ElsewhereState | undefined {
  if (sessionId && held.has(SESSION_LOCK + sessionId)) return "uploading";
  if (held.has(TASK_LOCK + id)) return "open";
  return undefined;
}

/**
 * Reattach a stored handle's file without asking — only when permission is
 * still granted and the file is provably unchanged. Anything else goes through
 * the Resume button, which can prompt and warn about a changed file.
 */
async function reopenSilently(handle: FileSystemFileHandle, fp: FileFingerprint): Promise<File | null> {
  try {
    const perm = await handle.queryPermission?.({ mode: "read" });
    if (perm !== "granted") return null;
    const file = await handle.getFile();
    const same = file.name === fp.name && file.size === fp.size && file.lastModified === fp.lastModified;
    return same ? file : null;
  } catch {
    return null;
  }
}

export class UploadManager {
  private tasks = new Map<string, UploadTask>();
  private listeners = new Set<() => void>();
  private itemListeners = new Set<(itemId: string, item: CommittedItem) => void>();
  /**
   * The run allowed to change each task. Every worker carries the generation
   * it started under and checks it before touching state, so a part still
   * unwinding from a paused or failed run can never write into a newer one —
   * and an old run's cleanup can never delete a newer run's controller.
   */
  private runs = new Map<string, { gen: number; controller: AbortController }>();
  private nextGen = 1;
  private presignCache = new Map<string, { url: string; expiresAt: number }>();
  private activeParts = 0;
  private snapshot: UploadSnapshot = EMPTY_SNAPSHOT;
  private dirty = false;
  private rafHandle: number | null = null;
  private rateSamples = new Map<string, { t: number; bytes: number }>();
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** Chromium file handles, kept for the Resume button's permission prompt. */
  private handles = new Map<string, FileSystemFileHandle>();
  /** Session creations in flight, so a quick pause and resume cannot open a second session. */
  private creating = new Map<string, Promise<CreateResult>>();
  /** Paused by the offline handler — and only these resume when the connection returns. */
  private autoPaused = new Set<string>();
  /** Releases for the task locks this tab holds. */
  private claims = new Map<string, () => void>();
  /** Lock names granted to this tab, to tell our own apart from another tab's in a query. */
  private ownedLocks = new Set<string>();
  private elsewherePoll: ReturnType<typeof setInterval> | null = null;
  private checkingElsewhere = false;
  private restoring: Promise<void> | null = null;

  /**
   * Notified after an item is committed, with the item the server returned.
   * A subscription rather than an assignable property: assigning to a field on
   * a shared object from inside an effect is exactly the mutation the React
   * Compiler refuses to reason about.
   */
  onItemCreated = (fn: (itemId: string, item: CommittedItem) => void): (() => void) => {
    this.itemListeners.add(fn);
    return () => this.itemListeners.delete(fn);
  };

  // --- store plumbing -------------------------------------------------------

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): UploadSnapshot => this.snapshot;

  /**
   * Progress events fire ~50x/second per part. Rebuilding the snapshot on every
   * one would thrash React, so notifications are coalesced to one frame.
   */
  private notify(immediate = false): void {
    if (immediate) {
      this.rebuild();
      return;
    }
    this.dirty = true;
    if (this.rafHandle != null) return;
    const schedule = typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame : (f: () => void) => setTimeout(f, 16);
    this.rafHandle = schedule(() => {
      this.rafHandle = null;
      if (this.dirty) this.rebuild();
    }) as unknown as number;
  }

  private rebuild(): void {
    this.dirty = false;
    const now = Date.now();
    let totalBytes = 0;
    let sentBytes = 0;
    let activeCount = 0;
    let doneCount = 0;
    let rate = 0;
    let remainingActiveBytes = 0;
    let attentionCount = 0;
    let uploading = 0;
    for (const t of [...this.tasks.values()]) {
      const sent = sentOf(t);
      const taskRate = this.sampleRate(t, sent, now);
      if (taskRate !== t.rate) this.tasks.set(t.id, { ...t, rate: taskRate });
      // Another tab's task is listed, but its bytes are not this tab's progress.
      if (t.elsewhere) continue;
      totalBytes += t.fingerprint.size;
      sentBytes += sent;
      if (t.status === "uploading" || t.status === "creating" || t.status === "completing") activeCount++;
      if (t.status === "uploading") {
        uploading++;
        rate += taskRate;
        remainingActiveBytes += Math.max(0, t.fingerprint.size - sent);
      }
      if (t.status === "done") doneCount++;
      if (t.status === "error" || t.status === "paused" || t.status === "needs-file") attentionCount++;
    }
    this.syncTicker(uploading > 0);

    const tasks = [...this.tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
    this.snapshot = {
      tasks,
      totalBytes,
      sentBytes,
      activeCount,
      doneCount,
      rate,
      remainingActiveBytes,
      attentionCount,
    };
    for (const fn of this.listeners) fn();
  }

  private sampleRate(t: UploadTask, sent: number, now: number): number {
    // Not sending means no speed — a paused upload must not keep showing the
    // last rate it had.
    if (t.status !== "uploading") {
      this.rateSamples.delete(t.id);
      return 0;
    }
    const prev = this.rateSamples.get(t.id);
    if (!prev) {
      this.rateSamples.set(t.id, { t: now, bytes: sent });
      return t.rate;
    }
    const dt = now - prev.t;
    if (dt < RATE_MIN_SAMPLE_MS) return t.rate;
    this.rateSamples.set(t.id, { t: now, bytes: sent });
    // A retried part restarts from zero, so `sent` can fall. That is not
    // negative throughput: the step counts as nothing and the next one is
    // measured from the new baseline.
    const instant = (Math.max(0, sent - prev.bytes) * 1000) / dt;
    // The first real measurement seeds the average. Easing up from zero would
    // show a fraction of the true speed, and a wildly long ETA, for seconds.
    if (t.rate === 0) return instant;
    const next = t.rate + (1 - Math.exp(-dt / RATE_TAU_MS)) * (instant - t.rate);
    return next < 1 ? 0 : next;
  }

  /** Progress events alone cannot show a stall, so tick while anything uploads. */
  private syncTicker(on: boolean): void {
    if (on && !this.ticker) {
      this.ticker = setInterval(() => this.notify(), TICK_MS);
    } else if (!on && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private update(id: string, patch: Partial<UploadTask>): void {
    const t = this.tasks.get(id);
    if (!t) return;
    this.tasks.set(id, { ...t, ...patch });
  }

  private setPart(id: string, n: number, patch: Partial<PartState>): void {
    const t = this.tasks.get(id);
    if (!t) return;
    this.update(id, { parts: t.parts.map((p) => (p.n === n ? { ...p, ...patch } : p)) });
  }

  private isCurrent(id: string, gen: number): boolean {
    return this.runs.get(id)?.gen === gen;
  }

  /** Abort a task's run (all of its parts) and retire its generation. */
  private stopRun(id: string): void {
    this.runs.get(id)?.controller.abort();
    this.runs.delete(id);
  }

  // --- persistence ----------------------------------------------------------

  private async persist(id: string): Promise<void> {
    const task = this.tasks.get(id);
    // A write landing after Cancel or completion must not resurrect the record,
    // and the record of a task another tab owns is that tab's to write.
    if (!task || task.status === "done" || task.elsewhere) return;
    const record: PersistedSession = {
      id: task.id,
      sessionId: task.sessionId,
      key: task.key,
      fingerprint: task.fingerprint,
      contentType: task.contentType,
      partSize: task.partSize,
      totalParts: task.parts.length,
      completedParts: task.parts
        .filter((p) => p.status === "done" && p.etag)
        .map((p) => ({ n: p.n, etag: p.etag!, size: p.size })),
      meta: task.meta,
      // mergeSession keeps an already-stored handle when this is undefined.
      handle: this.handles.get(task.id),
      createdAt: task.createdAt,
      updatedAt: Date.now(),
    };
    await mergeSession(record);
  }

  // --- tab ownership ----------------------------------------------------------

  /** Hold the task lock while this tab has the file, so other tabs leave the task alone. */
  private claim(id: string): void {
    const locks = lockManager();
    if (!locks || this.claims.has(id)) return;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.claims.set(id, release);
    const name = TASK_LOCK + id;
    locks
      .request(name, async () => {
        this.ownedLocks.add(name);
        try {
          await held;
        } finally {
          this.ownedLocks.delete(name);
        }
      })
      .catch(() => {});
  }

  private unclaim(id: string): void {
    this.claims.get(id)?.();
    this.claims.delete(id);
  }

  private async locksHeldElsewhere(): Promise<Set<string>> {
    const locks = lockManager();
    if (!locks) return new Set();
    try {
      const snap = await locks.query();
      return new Set(
        (snap.held ?? []).map((l) => l.name ?? "").filter((n) => n !== "" && !this.ownedLocks.has(n))
      );
    } catch {
      return new Set();
    }
  }

  /**
   * Run `fn` holding the session's lock, or report "busy" when another tab
   * holds it. Without Web Locks (or where the browser refuses them) it simply
   * runs, as it always did.
   */
  private async withSessionLock(sessionId: string, fn: () => Promise<void>): Promise<"ran" | "busy"> {
    const locks = lockManager();
    if (!locks) {
      await fn();
      return "ran";
    }
    const name = SESSION_LOCK + sessionId;
    let entered = false;
    const body = async (lock: Lock | null): Promise<"ran" | "busy"> => {
      if (!lock) return "busy";
      entered = true;
      this.ownedLocks.add(name);
      try {
        await fn();
      } finally {
        this.ownedLocks.delete(name);
      }
      return "ran";
    };
    try {
      // This tab's previous run of the session may still be unwinding (pause,
      // then resume straight away). Queue behind our own lock; only another
      // tab's lock means busy.
      return this.ownedLocks.has(name)
        ? await locks.request(name, body)
        : await locks.request(name, { ifAvailable: true }, body);
    } catch (e) {
      if (entered) throw e;
      await fn();
      return "ran";
    }
  }

  private syncElsewherePoll(): void {
    const any = [...this.tasks.values()].some((t) => t.elsewhere);
    if (any && !this.elsewherePoll) {
      this.elsewherePoll = setInterval(() => void this.checkElsewhere(), ELSEWHERE_POLL_MS);
    } else if (!any && this.elsewherePoll) {
      clearInterval(this.elsewherePoll);
      this.elsewherePoll = null;
    }
  }

  private async checkElsewhere(): Promise<void> {
    if (this.checkingElsewhere) return;
    this.checkingElsewhere = true;
    try {
      const held = await this.locksHeldElsewhere();
      for (const t of [...this.tasks.values()]) {
        if (!t.elsewhere) continue;
        const now = elsewhereOf(held, t.id, t.sessionId);
        if (now) {
          if (now !== t.elsewhere) {
            this.update(t.id, { elsewhere: now });
            this.notify(true);
          }
          continue;
        }
        await this.takeBack(t.id);
      }
    } finally {
      this.checkingElsewhere = false;
      this.syncElsewherePoll();
    }
  }

  /**
   * The other tab let go: it finished, cancelled, paused or closed. Re-read
   * what it left — IndexedDB for the ledger, the server for the session —
   * before offering the task here.
   */
  private async takeBack(id: string): Promise<void> {
    const rec = await getSession(id);
    const t = this.tasks.get(id);
    if (!t) return;
    const sessionId = rec?.sessionId ?? t.sessionId;
    if (!sessionId) {
      // Cancelled over there before it ever started.
      if (!rec) {
        this.forget(id);
      } else {
        this.update(id, { elsewhere: undefined, meta: { ...EMPTY_META, ...rec.meta } });
      }
      this.notify(true);
      return;
    }

    const res = await apiGet<{ session: ServerSession }>(`/api/tenant/library/uploads/${sessionId}`);
    const cur = this.tasks.get(id);
    if (!cur) return;
    const s = res.data?.session;
    if (s?.status === "COMPLETED") {
      this.update(id, {
        elsewhere: undefined,
        status: "done",
        error: undefined,
        parts: cur.parts.map((p) => ({ ...p, status: "done" as const, sent: p.size })),
      });
      this.unclaim(id);
    } else if (res.status === 404 || (s && s.status !== "PENDING")) {
      // Cancelled or expired over there.
      this.forget(id);
      void deleteSession(id);
    } else if (s) {
      this.update(id, {
        elsewhere: undefined,
        sessionId,
        key: rec?.key ?? cur.key,
        partSize: s.partSizeBytes,
        parts: layoutParts(cur.fingerprint.size, s.partSizeBytes, s.totalParts, partsFromServer(s.parts)),
        notice: undefined,
        ...(rec ? { meta: { ...EMPTY_META, ...rec.meta } } : {}),
      });
    } else {
      // The server could not be asked; the local ledger is the best there is.
      this.update(id, { elsewhere: undefined });
    }
    this.notify(true);
  }

  // --- public API -----------------------------------------------------------

  /**
   * Restore sessions from a previous page load. Nothing starts automatically:
   * silently consuming a user's uplink on page load is hostile, and on browsers
   * without File System Access the file must be re-picked anyway.
   *
   * Runs once per page: the provider can mount more than once while this
   * singleton lives on.
   */
  restore(): Promise<void> {
    if (!this.restoring) this.restoring = this.restoreOnce();
    return this.restoring;
  }

  private async restoreOnce(): Promise<void> {
    await pruneSessions();
    const [local, live, held] = await Promise.all([
      listSessions(),
      apiGet<ServerSession[]>("/api/tenant/library/uploads"),
      this.locksHeldElsewhere(),
    ]);
    // Only a successful answer can say a session is gone. A failed request
    // (offline, a deploy restarting the server) says nothing — treating it as
    // "nothing is live" deleted every resumable upload whenever the network
    // blinked during page load.
    const liveById = !live.error && Array.isArray(live.data) ? new Map(live.data.map((s) => [s.id, s])) : null;

    for (const rec of local) {
      // Added while this was in flight: the in-memory task is the newer one.
      if (this.tasks.has(rec.id)) continue;
      const elsewhere = elsewhereOf(held, rec.id, rec.sessionId);
      const server = rec.sessionId ? liveById?.get(rec.sessionId) : undefined;
      if (rec.sessionId && liveById && !server) {
        // Gone server-side. A tab still holding it cleans up its own record.
        if (!elsewhere) await deleteSession(rec.id);
        continue;
      }
      this.tasks.set(rec.id, await this.taskFromRecord(rec, server, elsewhere));
    }
    this.notify(true);
    this.syncElsewherePoll();
  }

  private async taskFromRecord(
    rec: PersistedSession,
    server: ServerSession | undefined,
    elsewhere: ElsewhereState | undefined
  ): Promise<UploadTask> {
    const partSize = server?.partSizeBytes ?? rec.partSize;
    const totalParts = server?.totalParts ?? rec.totalParts;
    // The server's part list decides what is done: a part whose ETag never
    // reached it would leave completion a part short, however sure IndexedDB
    // is. The local ledger only stands in when the server could not be asked.
    const done = server
      ? partsFromServer(server.parts)
      : new Map(rec.completedParts.map((p) => [p.n, { etag: p.etag, size: p.size }]));
    if (rec.handle) this.handles.set(rec.id, rec.handle);
    // Never take the file while another tab owns the task.
    const file = rec.handle && !elsewhere ? await reopenSilently(rec.handle, rec.fingerprint) : null;
    if (file) this.claim(rec.id);
    return {
      id: rec.id,
      sessionId: rec.sessionId,
      key: rec.key,
      file,
      fingerprint: rec.fingerprint,
      contentType: rec.contentType ?? contentTypeFor(rec.fingerprint),
      partSize,
      parts: layoutParts(rec.fingerprint.size, partSize, totalParts, done),
      status: file ? "paused" : "needs-file",
      notice: !file && !rec.sessionId ? QUEUED_BEFORE_RELOAD : undefined,
      canReopen: !file && !!rec.handle,
      elsewhere,
      meta: { ...EMPTY_META, ...rec.meta },
      createdAt: rec.createdAt,
      rate: 0,
    };
  }

  /** Queue screened files. Handles (Chromium) let them resume after a reload without a re-pick. */
  add(items: NewUpload[], meta?: Partial<UploadMeta>): string[] {
    const ids: string[] = [];
    const now = Date.now();
    items.forEach(({ file, contentType, handle }, i) => {
      const id = uid();
      if (handle) this.handles.set(id, handle);
      this.tasks.set(id, {
        id,
        sessionId: null,
        key: null,
        file,
        fingerprint: fingerprint(file),
        contentType: contentType ?? contentTypeFor(fingerprint(file)),
        partSize: 0,
        parts: [],
        status: "queued",
        meta: {
          ...EMPTY_META,
          ...meta,
          name: meta?.name ?? file.name.replace(/\.[^.]+$/, ""),
        },
        createdAt: now + i,
        rate: 0,
      });
      this.claim(id);
      void this.persist(id);
      ids.push(id);
    });
    this.notify(true);
    this.pump();
    return ids;
  }

  /** Reattach a re-picked file to a restored session. */
  reattach(id: string, file: File): { ok: boolean; error?: string } {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: "That upload is no longer in the queue." };
    if (t.elsewhere) return { ok: false, error: "This upload is open in another tab." };
    if (file.name !== t.fingerprint.name || file.size !== t.fingerprint.size) {
      return {
        ok: false,
        error: `That looks like a different file. Expected "${t.fingerprint.name}" at the same size.`,
      };
    }
    this.update(id, {
      file,
      status: "paused",
      notice: undefined,
      canReopen: false,
      // Before a session exists nothing has been sent, so a newer copy of the
      // file is simply the file to upload: record its identity.
      ...(t.sessionId ? {} : { fingerprint: fingerprint(file) }),
    });
    this.claim(id);
    void this.persist(id);
    this.notify(true);
    return { ok: true };
  }

  /**
   * Get a restored upload's file back from its stored handle (Chromium). Call
   * it straight from a click handler: asking for read permission needs user
   * activation, which is why restore() never prompts. The caller still runs
   * the file through isStale() and reattach(), exactly like a re-picked file.
   */
  async reopen(id: string): Promise<{ ok: true; file: File } | { ok: false; error: string }> {
    const handle = this.handles.get(id);
    if (!handle || !this.tasks.has(id)) return { ok: false, error: "Choose the file again to carry on." };
    try {
      const perm = handle.requestPermission ? await handle.requestPermission({ mode: "read" }) : "granted";
      if (perm !== "granted") {
        return { ok: false, error: "The browser was not allowed to read the file. Choose it again instead." };
      }
      return { ok: true, file: await handle.getFile() };
    } catch {
      return { ok: false, error: "The file could not be opened — it may have been moved or deleted. Choose it again." };
    }
  }

  /** True when bytes were already sent and the file changed since — resuming may corrupt it. */
  isStale(id: string, file: File): boolean {
    const t = this.tasks.get(id);
    return !!t && !!t.sessionId && file.lastModified !== t.fingerprint.lastModified;
  }

  setMeta(id: string, patch: Partial<UploadMeta>): void {
    const t = this.tasks.get(id);
    if (!t || t.elsewhere) return;
    this.update(id, { meta: { ...t.meta, ...patch } });
    void this.persist(id);
    this.notify(true);
  }

  setMetaForAll(patch: Partial<UploadMeta>): void {
    for (const t of [...this.tasks.values()]) {
      if (t.status === "done" || t.status === "aborted" || t.elsewhere) continue;
      this.update(t.id, { meta: { ...t.meta, ...patch } });
      void this.persist(t.id);
    }
    this.notify(true);
  }

  start(id: string): void {
    const t = this.tasks.get(id);
    if (!t || !t.file || t.elsewhere) return;
    if (t.status !== "paused" && t.status !== "error") return;
    this.autoPaused.delete(id);
    // Always "queued", even when a session already exists: pump() only schedules
    // queued tasks. runTask() recognises the existing sessionId and resumes
    // rather than creating a second one.
    this.update(id, {
      status: "queued",
      error: undefined,
      notice: undefined,
      parts: t.parts.map((p) => (p.status === "done" ? p : { ...p, attempt: 0, sent: 0, status: "pending" as const })),
    });
    this.notify(true);
    this.pump();
  }

  /**
   * Stop a task where it stands. Completion is deliberately not pausable: it
   * is one server call that cannot be recalled, so "pausing" it would only
   * hide that it is still happening.
   */
  private halt(id: string): boolean {
    const t = this.tasks.get(id);
    if (!t || (t.status !== "queued" && t.status !== "creating" && t.status !== "uploading")) return false;
    this.stopRun(id);
    this.update(id, { status: "paused", parts: resetInFlight(t.parts) });
    return true;
  }

  pause(id: string): void {
    this.autoPaused.delete(id);
    if (this.halt(id)) this.notify(true);
  }

  /** Queued tasks too: pausing only the running ones just lets the queue start the next. */
  pauseAll(): void {
    for (const t of [...this.tasks.values()]) {
      this.autoPaused.delete(t.id);
      this.halt(t.id);
    }
    this.notify(true);
  }

  /** Pause for a lost connection, remembering which tasks to resume when it returns. */
  pauseForOffline(): void {
    for (const t of [...this.tasks.values()]) {
      if (this.halt(t.id)) this.autoPaused.add(t.id);
    }
    this.notify(true);
  }

  /** Resume what pauseForOffline() paused. Uploads the user paused stay paused. */
  resumeAfterOffline(): void {
    const ids = [...this.autoPaused];
    this.autoPaused.clear();
    for (const id of ids) this.start(id);
  }

  resumeAll(): void {
    for (const t of [...this.tasks.values()]) {
      if (t.status === "paused" || (t.status === "error" && t.error?.retryable)) this.start(t.id);
    }
  }

  async cancel(id: string): Promise<void> {
    const t = this.tasks.get(id);
    // Another tab owns it, or it is mid-completion — the item is being created
    // and cancelling now would race it.
    if (!t || t.elsewhere || t.status === "completing") return;
    this.stopRun(id);
    this.forget(id);
    this.notify(true);
    await deleteSession(id);
    // A session still being created is aborted where that request resolves:
    // it finds the task gone.
    if (t.sessionId) await apiDelete(`/api/tenant/library/uploads/${t.sessionId}`);
  }

  /**
   * Begin again with a fresh session for the same file — the way out of an
   * expired or closed session, which no amount of retrying can revive. Needs
   * the File itself, so it is only offered while the file is attached.
   */
  startOver(id: string): void {
    const t = this.tasks.get(id);
    if (!t || !t.file || t.elsewhere || this.creating.has(id)) return;
    if (t.status === "completing" || t.status === "done") return;
    this.stopRun(id);
    const old = t.sessionId;
    this.update(id, {
      sessionId: null,
      key: null,
      partSize: 0,
      parts: [],
      status: "queued",
      error: undefined,
      notice: undefined,
      fingerprint: fingerprint(t.file),
    });
    void this.persist(id);
    // The old session is dead or dying; aborting it frees whatever quota it
    // still reserves instead of waiting for the expiry sweep.
    if (old) void apiDelete(`/api/tenant/library/uploads/${old}`);
    this.notify(true);
    this.pump();
  }

  /** Drop finished rows from the queue view; does not touch the uploaded files. */
  clearFinished(): void {
    for (const t of [...this.tasks.values()]) {
      if (t.status === "done" || t.status === "aborted") {
        void deleteSession(t.id);
        this.forget(t.id);
      }
    }
    this.notify(true);
  }

  hasActive(): boolean {
    for (const t of this.tasks.values()) {
      if (t.elsewhere) continue;
      if (t.status === "queued" || t.status === "uploading" || t.status === "creating" || t.status === "completing") {
        return true;
      }
    }
    return false;
  }

  /** Every trace of a task in this tab. */
  private forget(id: string): void {
    this.tasks.delete(id);
    this.handles.delete(id);
    this.rateSamples.delete(id);
    this.autoPaused.delete(id);
    this.unclaim(id);
  }

  // --- engine ---------------------------------------------------------------

  /**
   * Start queued tasks while there is room. Synchronous: runTask flips a task
   * out of "queued" before its first await, so each pass sees the true count.
   */
  private pump(): void {
    const started = new Set<string>();
    for (;;) {
      const all = [...this.tasks.values()];
      const running = all.filter((t) => t.status === "uploading" || t.status === "creating").length;
      if (running >= MAX_ACTIVE_FILES) return;
      const next = all
        .filter((t) => t.status === "queued" && t.file && !t.elsewhere && !started.has(t.id))
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!next) return;
      started.add(next.id);
      void this.runTask(next.id);
    }
  }

  private async runTask(id: string): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || !task.file || task.status !== "queued") return;

    const gen = this.nextGen++;
    const controller = new AbortController();
    this.runs.set(id, { gen, controller });
    this.update(id, { status: task.sessionId ? "uploading" : "creating" });
    this.notify(true);

    try {
      if (!task.sessionId) {
        const created = await this.createSession(id);
        // Paused or cancelled while the request was out. createSession has
        // already kept (pause) or aborted (cancel) whatever the server made.
        if (!this.isCurrent(id, gen)) return;
        if (!created.ok) {
          this.fail(id, created.message, created.retryable);
          return;
        }
      }
      const sessionId = this.tasks.get(id)?.sessionId;
      if (!sessionId) return;

      const outcome = await this.withSessionLock(sessionId, () => this.drive(id, gen, controller.signal));
      if (outcome === "busy" && this.isCurrent(id, gen)) {
        this.stopRun(id);
        const t = this.tasks.get(id);
        if (t) this.update(id, { status: "paused", elsewhere: "uploading", parts: resetInFlight(t.parts) });
        this.notify(true);
        this.syncElsewherePoll();
      }
    } catch (e) {
      if (isAbort(e) || !this.isCurrent(id, gen)) return;
      this.fail(id, e instanceof Error ? e.message : "Upload failed.", true);
    } finally {
      if (this.isCurrent(id, gen)) this.runs.delete(id);
      this.pump();
    }
  }

  private createSession(id: string): Promise<CreateResult> {
    const inflight = this.creating.get(id);
    if (inflight) return inflight;
    const p = this.requestSession(id).finally(() => this.creating.delete(id));
    this.creating.set(id, p);
    return p;
  }

  /**
   * Deliberately not abortable. Cutting the request off in the browser would
   * not stop the server creating the session — it would only stop us learning
   * its id, orphaning the session and its quota reservation. Waiting for the
   * answer means a paused task keeps the session and a cancelled one can
   * always abort it.
   */
  private async requestSession(id: string): Promise<CreateResult> {
    const task = this.tasks.get(id);
    if (!task || !task.file) return { ok: false, message: "The file is no longer available.", retryable: false };
    const file = task.file;
    const res = await apiPost<{
      session: { id: string; key: string; partSizeBytes: number; totalParts: number };
    }>("/api/tenant/library/uploads", {
      filename: file.name,
      contentType: task.contentType,
      totalBytes: file.size,
      folderId: task.meta.folderId,
      // The create route rejects an empty title; a cleared field means "none".
      title: task.meta.title?.trim() || undefined,
      description: task.meta.description?.trim() || undefined,
    });
    if (res.error || !res.data) {
      return {
        ok: false,
        message: res.error?.message ?? "Could not start the upload.",
        retryable: isRetryableStatus(res.status ?? 0),
      };
    }
    const s = res.data.session;
    if (!this.tasks.has(id)) {
      // Cancelled while the request was out. The session exists now and holds
      // a quota reservation, so abort it.
      void apiDelete(`/api/tenant/library/uploads/${s.id}`);
      return { ok: false, message: "Cancelled.", retryable: false };
    }
    this.update(id, {
      sessionId: s.id,
      key: s.key,
      partSize: s.partSizeBytes,
      parts: layoutParts(file.size, s.partSizeBytes, s.totalParts, new Map()),
    });
    await this.persist(id);
    return { ok: true };
  }

  /** Send a session's remaining parts and complete it. Runs under the session lock. */
  private async drive(id: string, gen: number, signal: AbortSignal): Promise<void> {
    const t = this.tasks.get(id);
    if (!t || !t.file || !this.isCurrent(id, gen)) return;
    const file = t.file;
    // Unsent parts are laid out against the attached file: a restored task
    // only has the layout its record (or the server) described.
    this.update(id, {
      status: "uploading",
      parts: t.parts.map((p) => {
        if (p.status === "done") return p;
        const start = (p.n - 1) * t.partSize;
        const end = Math.min(file.size, start + t.partSize);
        return { ...p, size: Math.max(0, end - start), sent: 0, status: "pending" as const };
      }),
    });
    this.notify(true);

    await this.uploadParts(id, gen, signal);

    const after = this.tasks.get(id);
    if (!after || !this.isCurrent(id, gen) || after.status !== "uploading") return;
    if (after.parts.some((p) => p.status !== "done")) return;

    this.update(id, { status: "completing" });
    this.notify(true);
    await this.complete(id, gen, signal);
  }

  private async uploadParts(id: string, gen: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted || !this.isCurrent(id, gen)) return;
      const task = this.tasks.get(id);
      if (!task || task.status !== "uploading") return;

      let inFlight = 0;
      let next: PartState | undefined;
      for (const p of task.parts) {
        // "retrying" is in flight: its worker is sleeping through backoff and
        // will send it again. Counting it as pending started a second worker
        // for the same part.
        if (p.status === "active" || p.status === "retrying") inFlight++;
        else if (p.status === "pending" && !next) next = p;
      }
      if (!next) {
        if (inFlight === 0) return;
        await sleep(50, signal);
        continue;
      }
      if (this.activeParts >= MAX_ACTIVE_PARTS || inFlight >= MAX_ACTIVE_PARTS) {
        await sleep(50, signal);
        continue;
      }

      this.activeParts++;
      this.setPart(id, next.n, { status: "active", sent: 0 });
      void this.uploadOnePart(id, gen, next.n, signal)
        .catch(() => {})
        .finally(() => {
          this.activeParts--;
        });
      await sleep(0);
    }
  }

  /** Park a part in "retrying" for its backoff. Throws AbortError if the run stops meanwhile. */
  private async backoff(id: string, n: number, attempt: number, signal: AbortSignal): Promise<void> {
    this.setPart(id, n, { status: "retrying", sent: 0 });
    this.notify(true);
    await sleep(delayFor(attempt), signal);
  }

  private expire(id: string): void {
    this.fail(id, EXPIRED_MESSAGE, false, true);
  }

  private async uploadOnePart(id: string, gen: number, n: number, signal: AbortSignal): Promise<void> {
    const task = this.tasks.get(id);
    const part = task?.parts.find((p) => p.n === n);
    if (!task || !task.file || !task.sessionId || !part) return;

    const { sessionId, partSize } = task;
    const totalParts = task.parts.length;
    const start = (n - 1) * partSize;
    const blob = task.file.slice(start, start + part.size);
    /** False once this run was paused, failed or replaced: from then on, hands off. */
    const live = () => !signal.aborted && this.isCurrent(id, gen);

    let attempt = part.attempt;
    let resigned = false;
    let forcePresign = false;
    let lastError = "Could not get an upload URL for this file.";

    while (attempt < MAX_ATTEMPTS) {
      const signed = await this.presignPart(sessionId, n, forcePresign || attempt > 0, totalParts);
      if (!live()) return;
      forcePresign = false;
      if (!signed.url) {
        if (SESSION_GONE.has(signed.status)) return this.expire(id);
        if (!isRetryableStatus(signed.status)) {
          this.setPart(id, n, { status: "error" });
          // Signed out (401) or forbidden (403) can be fixed by signing back
          // in, so it is worth a Retry button; a 400 is not.
          this.fail(id, signed.message, signed.status === 401 || signed.status === 403);
          return;
        }
        lastError = signed.message;
        await this.backoff(id, n, attempt++, signal);
        continue;
      }

      this.setPart(id, n, { status: "active", sent: 0 });
      const res = await putPart({
        url: signed.url,
        body: blob,
        signal,
        onProgress: (sent) => {
          if (!live()) return;
          this.setPart(id, n, { sent });
          this.notify();
        },
      });
      if (!live()) return;

      if (res.ok) {
        this.setPart(id, n, { sent: part.size });
        const recorded = await this.recordPart(sessionId, n, res.etag, part.size, signal);
        if (!live()) return;
        if (recorded === "recorded") {
          this.setPart(id, n, { status: "done", sent: part.size, etag: res.etag, attempt: 0 });
          void this.persist(id);
          this.notify(true);
          return;
        }
        if (recorded === "gone") return this.expire(id);
        // The bytes are in storage but the server never heard about them, and
        // completion is built from the server's list — so the part is sent
        // again rather than called done.
        if (attempt + 1 < MAX_ATTEMPTS) {
          this.setPart(id, n, { status: "pending", sent: 0, attempt: attempt + 1 });
          this.notify(true);
          return;
        }
        this.setPart(id, n, { status: "error", sent: 0 });
        this.fail(id, "Could not save upload progress to the server. Press Retry to carry on.", true);
        return;
      }

      if (res.status === -2) return; // aborted by pause/cancel

      // A 403 from S3 almost always means the presigned URL expired, which a
      // fresh URL fixes — so one re-presign, after a backoff, without spending
      // an attempt. A second 403 on a fresh URL is not expiry, and retrying it
      // in a loop would only hide the real problem.
      if (res.status === 403) {
        if (resigned) {
          this.setPart(id, n, { status: "error" });
          this.fail(
            id,
            "Storage refused this upload even with a fresh link. Check the storage credentials and the bucket's CORS policy, then retry.",
            true
          );
          return;
        }
        resigned = true;
        forcePresign = true;
        this.presignCache.delete(`${sessionId}:${n}`);
        await this.backoff(id, n, 0, signal);
        continue;
      }

      // A missing ETag (-1) is a bucket misconfiguration; retrying cannot fix
      // it, and neither can retrying a 4xx.
      if (res.status === -1 || !isRetryableStatus(res.status)) {
        this.setPart(id, n, { status: "error" });
        this.fail(id, res.message, false);
        return;
      }

      lastError = res.message;
      await this.backoff(id, n, attempt++, signal);
    }

    // Falling out of the loop means the attempt budget is spent. The part must
    // not be left pending: the scheduler would re-dispatch it, this function
    // would exit on its first loop test, and the two would spin in a hot loop
    // that never surfaces an error.
    if (!live()) return;
    this.setPart(id, n, { status: "error" });
    this.fail(id, lastError, true);
  }

  /**
   * Tell the server a part landed. Retried with backoff: completion is built
   * from the server's list, so an unrecorded part leaves the upload a part
   * short however many bytes reached storage.
   */
  private async recordPart(
    sessionId: string,
    partNumber: number,
    etag: string,
    sizeBytes: number,
    signal: AbortSignal
  ): Promise<"recorded" | "gone" | "failed"> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const res = await apiPut(`/api/tenant/library/uploads/${sessionId}/parts`, { partNumber, etag, sizeBytes });
      if (!res.error) return "recorded";
      const status = res.status ?? 0;
      if (SESSION_GONE.has(status)) return "gone";
      if (!isRetryableStatus(status)) return "failed";
      if (attempt < MAX_ATTEMPTS - 1) await sleep(delayFor(attempt), signal);
    }
    return "failed";
  }

  private async presignPart(
    sessionId: string,
    partNumber: number,
    force: boolean,
    lastPart: number
  ): Promise<{ url: string | null; message: string; status: number }> {
    const cacheKey = `${sessionId}:${partNumber}`;
    const hit = this.presignCache.get(cacheKey);
    // 30s of headroom so a URL cannot expire mid-flight.
    if (!force && hit && hit.expiresAt - 30_000 > Date.now()) return { url: hit.url, message: "", status: 200 };

    // Presign a window around this part so one round trip serves several. The
    // window stops at the last part: the server rejects the whole batch if any
    // number is beyond the session's part count, which would otherwise 400
    // every upload smaller than PRESIGN_WINDOW parts — i.e. almost all of them.
    const end = Math.min(partNumber + PRESIGN_WINDOW - 1, lastPart);
    const window: number[] = [];
    for (let n = partNumber; n <= end; n++) window.push(n);

    const res = await apiPost<{ parts: { partNumber: number; url: string }[]; expiresInSeconds: number }>(
      `/api/tenant/library/uploads/${sessionId}/parts`,
      { partNumbers: window }
    );
    if (res.error || !res.data) {
      return {
        url: null,
        message: res.error?.message ?? "Could not get an upload URL for this file.",
        // Kept so the caller can tell a dead session (404/409/410) from a
        // blip; dropping it made an expired upload retry forever.
        status: res.status ?? 0,
      };
    }
    const expiresAt = Date.now() + res.data.expiresInSeconds * 1000;
    for (const p of res.data.parts) {
      this.presignCache.set(`${sessionId}:${p.partNumber}`, { url: p.url, expiresAt });
    }
    const url = this.presignCache.get(cacheKey)?.url;
    return url
      ? { url, message: "", status: 200 }
      : { url: null, message: "The server did not return an upload URL for this part.", status: 500 };
  }

  private async complete(id: string, gen: number, signal: AbortSignal): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || !task.sessionId) return;
    const { meta } = task;
    // The server refuses a paid item without a price (price_required). Saying
    // so here puts the fix in the message rather than a failed request.
    if (!meta.isFree && (meta.priceCents == null || meta.priceCents <= 0)) {
      this.fail(id, "Set a price above zero for this paid item, then press Retry.", true);
      return;
    }
    const body = {
      name: meta.name.trim() || task.fingerprint.name,
      title: meta.title?.trim() || null,
      description: meta.description?.trim() || null,
      folderId: meta.folderId,
      tagIds: meta.tagIds,
      isPublic: meta.isPublic,
      isFree: meta.isFree,
      priceCents: meta.priceCents,
      currency: meta.currency,
    };

    // The route is idempotent — a second call returns the item the first one
    // made — so a request lost in transit is simply sent again.
    for (let attempt = 0; ; attempt++) {
      const res = await apiPost<{ item: CommittedItem }>(
        `/api/tenant/library/uploads/${task.sessionId}/complete`,
        body
      );
      if (res.data && !res.error) {
        this.finish(id, res.data.item);
        return;
      }
      if (!this.isCurrent(id, gen)) return;
      const status = res.status ?? 0;
      const code = res.error?.code;
      if (SESSION_GONE.has(status)) return this.expire(id);
      if (code === "incomplete" || code === "no_parts") {
        await this.syncPartsFromServer(id);
        if (this.isCurrent(id, gen)) {
          this.fail(id, "Some parts never reached the server. Press Retry to send them again.", true);
        }
        return;
      }
      if (isRetryableStatus(status) && attempt < MAX_ATTEMPTS - 1) {
        await sleep(delayFor(attempt), signal);
        continue;
      }
      // A 400 here is about the details (price, folder, tags). The session is
      // still open, so fixing them and pressing Retry works.
      this.fail(id, res.error?.message ?? "Could not finish the upload.", isRetryableStatus(status) || status === 400);
      return;
    }
  }

  private finish(id: string, item: CommittedItem): void {
    if (!this.tasks.has(id)) return;
    this.update(id, { status: "done", itemId: item.id, error: undefined });
    void deleteSession(id);
    this.unclaim(id);
    this.notify(true);
    for (const fn of this.itemListeners) fn(item.id, item);
  }

  /** Re-read which parts the server holds, and queue the rest to be sent again. */
  private async syncPartsFromServer(id: string): Promise<void> {
    const t = this.tasks.get(id);
    if (!t?.sessionId) return;
    const res = await apiGet<{ session: ServerSession }>(`/api/tenant/library/uploads/${t.sessionId}`);
    const cur = this.tasks.get(id);
    const s = res.data?.session;
    if (!cur || !s) return;
    this.update(id, {
      parts: layoutParts(cur.fingerprint.size, s.partSizeBytes, s.totalParts, partsFromServer(s.parts)),
    });
    void this.persist(id);
    this.notify(true);
  }

  private fail(id: string, message: string, retryable: boolean, expired = false): void {
    const t = this.tasks.get(id);
    if (!t) return;
    // End the whole run: sibling parts still sending would otherwise keep
    // uploading into a task that has already failed.
    this.stopRun(id);
    const parts = resetInFlight(t.parts);
    // A retryable failure while the browser is offline is the connection, not
    // the upload. Treat it as the offline pause, so it carries on by itself
    // when the network returns instead of waiting for a Retry click.
    if (retryable && !expired && typeof navigator !== "undefined" && navigator.onLine === false) {
      this.autoPaused.add(id);
      this.update(id, { status: "paused", parts, error: undefined });
    } else {
      this.update(id, { status: "error", parts, error: { message, retryable, ...(expired ? { expired } : {}) } });
    }
    this.notify(true);
  }
}

let singleton: UploadManager | null = null;

/** One manager per tab: uploads must survive route changes. */
export function getUploadManager(): UploadManager {
  if (!singleton) singleton = new UploadManager();
  return singleton;
}
