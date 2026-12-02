"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/progress-bar";
import { Icon } from "@/components/icon";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { formatBytes, formatEta, formatRate } from "@/lib/media/format";
import { needsTranscodeForPlayback } from "@/lib/media/upload-types";
import { useUploadManager } from "@/lib/client/uploads/use-uploads";
import type { UploadTask } from "@/lib/client/uploads/types";
import { UploadMetaForm } from "./upload-meta-form";
import type { Named } from "./upload-queue";

const STATUS_LABEL: Record<UploadTask["status"], string> = {
  queued: "Queued",
  creating: "Starting",
  uploading: "Uploading",
  paused: "Paused",
  error: "Failed",
  completing: "Finishing",
  done: "Done",
  aborted: "Cancelled",
  "needs-file": "Needs file",
};

/** Semantic status tokens, never --chart-N: these mean good/bad, not "different". */
const STATUS_COLOR: Record<UploadTask["status"], string> = {
  queued: "var(--muted-foreground)",
  creating: "var(--info)",
  uploading: "var(--info)",
  paused: "var(--warning)",
  error: "var(--destructive)",
  completing: "var(--info)",
  done: "var(--success)",
  aborted: "var(--muted-foreground)",
  "needs-file": "var(--warning)",
};

/**
 * Below this much progress, Cancel just cancels. Above it, losing the upload
 * means sending the whole file again — on a 2 GB file, a one-click mistake
 * worth an hour — so it asks first.
 */
const CONFIRM_CANCEL_PCT = 10;

export function UploadRow({
  task,
  folders,
  tags,
  onTagCreated,
  onPreview,
}: {
  task: UploadTask;
  folders: Named[];
  tags: Named[];
  onTagCreated: (tag: Named) => void;
  /** Opens the finished item. Omit on surfaces with no preview host. */
  onPreview?: (itemId: string) => void;
}) {
  const manager = useUploadManager();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  /** Why re-selecting the file did not work, shown beside the button that was pressed. */
  const [refileError, setRefileError] = useState<string | null>(null);
  const refileRef = useRef<HTMLInputElement>(null);

  const sent = task.parts.reduce((n, p) => n + (p.status === "done" ? p.size : p.sent), 0);
  const total = task.fingerprint.size;
  const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  const uploading = task.status === "uploading";
  const eta = uploading && task.rate > 0 ? (total - sent) / task.rate : 0;
  const elsewhere = task.elsewhere;
  const name = task.fingerprint.name;

  // Preview straight from the in-memory File — no round trip to storage.
  // Derived with useMemo rather than set from an effect: setState inside an
  // effect makes every row render twice, which is real cost across a long queue.
  const thumb = useMemo(
    () => (task.file && task.file.type.startsWith("image/") ? URL.createObjectURL(task.file) : null),
    [task.file]
  );
  useEffect(() => {
    if (!thumb) return;
    return () => URL.revokeObjectURL(thumb);
  }, [thumb]);

  // Pause stops sending parts; once "Finishing" the completion call is already
  // out and cannot be recalled, so the button would promise something it
  // cannot do.
  const canPause = !elsewhere && (task.status === "uploading" || task.status === "creating");
  const canCancel = !elsewhere && task.status !== "done" && task.status !== "completing";
  const canStartOver = !elsewhere && task.status === "error" && !!task.error?.expired && !!task.file;

  /** Attach a file the user picked or reopened, guarding against a changed file. */
  async function attach(file: File) {
    setRefileError(null);
    if (manager.isStale(task.id, file)) {
      const yes = await confirm({
        title: "This file has changed. Resume anyway?",
        description:
          "The file you chose is not the same as when the upload started. Carrying on would join two different versions and may leave a damaged file. To be safe, cancel this upload and start it again.",
        confirmLabel: "Resume anyway",
        destructive: true,
      });
      if (!yes) return;
    }
    const res = manager.reattach(task.id, file);
    if (!res.ok) setRefileError(res.error ?? "That file could not be used to continue this upload.");
    else manager.start(task.id);
  }

  /** Chromium: reopen the remembered file. Runs from the click, which the permission prompt needs. */
  async function reopen() {
    setRefileError(null);
    const res = await manager.reopen(task.id);
    if (!res.ok) {
      setRefileError(res.error);
      return;
    }
    await attach(res.file);
  }

  async function cancel() {
    if (pct > CONFIRM_CANCEL_PCT) {
      const yes = await confirm({
        title: "Cancel this upload?",
        description: `${pct}% of "${name}" has been sent. Cancelling throws that away — adding the file later means uploading all ${formatBytes(total)} again.`,
        confirmLabel: "Cancel upload",
        cancelLabel: "Keep uploading",
        destructive: true,
      });
      if (!yes) return;
    }
    void manager.cancel(task.id);
  }

  return (
    <li className="rounded-[12px] border-2 border-border bg-card p-3">
      <div className="flex items-start gap-3">
        <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-2 border-border bg-background">
          {thumb ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumb} alt="" className="size-full object-cover" />
          ) : (
            <Icon name="file" className="size-5 text-muted-foreground" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-bold" title={name}>
              {name}
            </span>
            {elsewhere ? (
              <Badge color="var(--info)">Another tab</Badge>
            ) : (
              <Badge color={STATUS_COLOR[task.status]}>{STATUS_LABEL[task.status]}</Badge>
            )}
          </div>

          <div className="num mt-1 text-xs text-muted-foreground">
            {formatBytes(sent)} of {formatBytes(total)} · {pct}%
            {uploading && task.rate > 0 ? ` · ${formatRate(task.rate)}` : ""}
            {eta > 0 ? ` · ${formatEta(eta)}` : ""}
          </div>

          {task.status !== "done" && task.status !== "aborted" ? (
            <div className="mt-2">
              <ProgressBar
                value={pct}
                size="sm"
                color={elsewhere ? "var(--info)" : STATUS_COLOR[task.status]}
                label={`Upload progress for ${name}`}
              />
            </div>
          ) : null}

          {task.status !== "aborted" && needsTranscodeForPlayback(task.contentType) ? (
            <p className="mt-1.5 text-xs text-muted-foreground">Will be converted for streaming after upload</p>
          ) : null}

          {elsewhere ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {elsewhere === "uploading"
                ? "Uploading in another tab. Follow it there — this row updates when that tab lets go."
                : "Open in another tab. Carry on there, or close that tab to continue it here."}
            </p>
          ) : null}

          {task.error && !elsewhere ? (
            <p role="alert" className="mt-2 text-xs font-bold text-destructive">
              {task.error.message}
            </p>
          ) : null}

          {task.status === "needs-file" && !elsewhere ? (
            <div className="mt-2 rounded-[8px] border-2 border-dashed border-border bg-background p-2">
              <p className="text-xs text-muted-foreground">
                {task.notice ??
                  (task.canReopen
                    ? `This upload was interrupted at ${pct}%. Resume to carry on — the browser may ask to read the file again.`
                    : `This upload was interrupted. Choose the same file again to carry on from ${pct}%.`)}
              </p>
              <input
                ref={refileRef}
                type="file"
                className="hidden"
                aria-label={`Choose ${name} again`}
                tabIndex={-1}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void attach(f);
                }}
              />
              <div className="mt-2 flex flex-wrap gap-2">
                {task.canReopen ? (
                  <Button type="button" size="sm" onClick={() => void reopen()}>
                    <Icon name="play" /> Resume
                  </Button>
                ) : null}
                <Button type="button" size="sm" variant="outline" onClick={() => refileRef.current?.click()}>
                  Choose the file again
                </Button>
              </div>
              {refileError ? (
                <p role="alert" className="mt-2 text-xs font-bold text-destructive">
                  {refileError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {task.status === "done" && task.itemId && onPreview ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Preview ${name}`}
              title="Preview"
              onClick={() => onPreview(task.itemId!)}
            >
              <Icon name="eye" />
            </Button>
          ) : null}
          {canPause ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Pause upload of ${name}`}
              title="Pause"
              onClick={() => manager.pause(task.id)}
            >
              <Icon name="pause" />
            </Button>
          ) : null}
          {task.status === "paused" && task.file && !elsewhere ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Resume upload of ${name}`}
              title="Resume"
              onClick={() => manager.start(task.id)}
            >
              <Icon name="play" />
            </Button>
          ) : null}
          {task.status === "error" && task.error?.retryable && task.file && !elsewhere ? (
            <Button type="button" size="sm" variant="outline" onClick={() => manager.start(task.id)}>
              Retry
            </Button>
          ) : null}
          {canStartOver ? (
            <Button type="button" size="sm" variant="outline" onClick={() => manager.startOver(task.id)}>
              <Icon name="refresh" /> Start over
            </Button>
          ) : null}
          {canCancel ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Cancel upload of ${name}`}
              title="Cancel"
              onClick={() => void cancel()}
            >
              <Icon name="x" />
            </Button>
          ) : null}
          {/* The other tab owns the details too; edits here would be overwritten. */}
          {!elsewhere ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`${open ? "Hide" : "Edit"} details for ${name}`}
              title={open ? "Hide details" : "Edit details"}
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              <Icon name={open ? "chevron-down" : "chevron-right"} />
            </Button>
          ) : null}
        </div>
      </div>

      {open && !elsewhere ? (
        <div className="mt-3 border-t-2 border-border pt-3">
          <UploadMetaForm task={task} folders={folders} tags={tags} onTagCreated={onTagCreated} />
        </div>
      ) : null}
    </li>
  );
}
