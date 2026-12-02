"use client";

import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { cn } from "@/lib/utils";
import { useUploadManager } from "@/lib/client/uploads/use-uploads";
import {
  ACCEPT_ATTRIBUTE,
  PICKER_TYPES,
  bytesAwaitingReservation,
  isJunkFile,
  screenFiles,
  type PickedFile,
  type RejectedFile,
} from "@/lib/client/uploads/validate";
import type { UploadMeta } from "@/lib/client/uploads/types";

/** Read a file out of a dropped entry; null when the browser will not hand it over. */
function entryFile(entry: FileSystemEntry): Promise<File | null> {
  return new Promise((resolve) => (entry as FileSystemFileEntry).file(resolve, () => resolve(null)));
}

/**
 * Drag-and-drop target with a real Browse button.
 *
 * The button is not optional: drag-and-drop is unreachable by keyboard and by
 * most assistive tech, so a drop-only zone is inaccessible.
 *
 * Every file is screened here — type, size, remaining storage — before the
 * manager sees it, so a file that cannot be uploaded is refused with its
 * reason instead of becoming a failed row after a round trip.
 */
export function UploadDropzone({
  defaultMeta,
  disabled,
  disabledReason,
  availableBytes,
}: {
  defaultMeta?: Partial<UploadMeta>;
  disabled?: boolean;
  disabledReason?: string;
  /**
   * Storage still free for new uploads (quota − used − reserved), from the
   * page's storage figures. Omit to leave the quota check to the server.
   */
  availableBytes?: number;
}) {
  const manager = useUploadManager();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [rejected, setRejected] = useState<RejectedFile[]>([]);
  const dragDepth = useRef(0);

  const addFiles = useCallback(
    (picked: PickedFile[]) => {
      if (disabled || picked.length === 0) return;
      // The page's figures cannot include files queued here that have not
      // reserved their space yet, so those come off the top.
      const room =
        availableBytes == null
          ? null
          : Math.max(0, availableBytes - bytesAwaitingReservation(manager.getSnapshot().tasks));
      const { accepted, rejected: refused } = screenFiles(picked, { availableBytes: room });
      // Each drop replaces the list: it describes the files just added.
      setRejected(refused);
      if (accepted.length > 0) manager.add(accepted, defaultMeta);
    },
    [manager, defaultMeta, disabled, availableBytes]
  );

  /** Prefer showOpenFilePicker so Chromium can resume after a reload without a re-pick. */
  const browse = useCallback(async () => {
    if (disabled) return;
    if (typeof window !== "undefined" && window.showOpenFilePicker) {
      try {
        const handles = await window.showOpenFilePicker({ multiple: true, types: PICKER_TYPES });
        const files = await Promise.all(handles.map((h) => h.getFile()));
        addFiles(files.map((file, i) => ({ file, handle: handles[i] })));
        return;
      } catch (e) {
        // Dismissing the picker is a choice, not a failure.
        if ((e as DOMException)?.name === "AbortError") return;
        // Anything else — a cross-origin frame, a permissions policy, a type
        // list this browser rejects — falls back to the plain input below
        // rather than leaving the button dead.
      }
    }
    inputRef.current?.click();
  }, [addFiles, disabled]);

  /** Recursively flatten a dropped directory, leaving out OS metadata files. */
  const walkEntry = useCallback(async (entry: FileSystemEntry, out: PickedFile[]): Promise<void> => {
    if (entry.isFile) {
      if (isJunkFile(entry.name)) return;
      const file = await entryFile(entry);
      if (file) out.push({ file });
      return;
    }
    if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve) =>
          reader.readEntries(resolve, () => resolve([]))
        );
        if (batch.length === 0) break;
        for (const child of batch) await walkEntry(child, out);
      }
    }
  }, []);

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (disabled) return;

      // Everything is read off the DataTransfer synchronously: the browser
      // empties it as soon as this handler yields, so an entry or handle asked
      // for after the first await comes back null.
      const fallback = Array.from(e.dataTransfer.files ?? []);
      const dropped = Array.from(e.dataTransfer.items ?? [])
        .filter((i) => i.kind === "file")
        .map((i) => ({
          entry: i.webkitGetAsEntry?.() ?? null,
          // A handle lets Chromium resume a dropped file after a reload
          // without asking for it again, like one picked with Browse.
          handle: i.getAsFileSystemHandle?.().catch(() => null) ?? null,
          file: i.getAsFile(),
        }));

      if (dropped.length === 0) {
        addFiles(fallback.map((file) => ({ file })));
        return;
      }

      const out: PickedFile[] = [];
      for (const d of dropped) {
        if (d.entry?.isDirectory) {
          await walkEntry(d.entry, out);
          continue;
        }
        const handle = await d.handle;
        const file = d.file ?? (d.entry ? await entryFile(d.entry) : null);
        if (!file) continue;
        out.push({ file, handle: handle?.kind === "file" ? (handle as FileSystemFileHandle) : undefined });
      }
      addFiles(out);
    },
    [addFiles, disabled, walkEntry]
  );

  return (
    <div
      onDragEnter={(e) => {
        e.preventDefault();
        dragDepth.current++;
        if (!disabled) setDragging(true);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => {
        dragDepth.current--;
        if (dragDepth.current <= 0) setDragging(false);
      }}
      onDrop={onDrop}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData?.files ?? []);
        if (files.length > 0) addFiles(files.map((file) => ({ file })));
      }}
      className={cn(
        "rounded-[14px] border-2 border-dashed border-border bg-card p-6 text-center transition-colors",
        dragging && "border-primary bg-accent",
        disabled && "opacity-60"
      )}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPT_ATTRIBUTE}
        className="hidden"
        aria-label="Choose files to upload"
        tabIndex={-1}
        onChange={(e) => {
          addFiles(Array.from(e.target.files ?? []).map((file) => ({ file })));
          e.target.value = "";
        }}
      />
      <Icon name="upload" className="mx-auto size-8 text-muted-foreground" />
      <p className="mt-2 font-heading text-base">
        {disabled ? (disabledReason ?? "Uploads unavailable") : "Drop files here"}
      </p>
      {!disabled ? (
        <>
          <p id="dropzone-hint" className="mt-1 text-sm text-muted-foreground">
            Video, audio, PDFs, images and documents. Up to 2 GB each — large uploads resume if interrupted.
          </p>
          <Button type="button" onClick={browse} className="mt-4" aria-describedby="dropzone-hint">
            <Icon name="plus" /> Browse files
          </Button>
        </>
      ) : null}

      {rejected.length > 0 ? (
        <div
          role="alert"
          className="mt-4 rounded-[10px] border-2 border-border bg-background p-3 text-left"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-bold">
              {rejected.length === 1 ? "1 file was not added" : `${rejected.length} files were not added`}
            </p>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Dismiss the list of files that were not added"
              title="Dismiss"
              onClick={() => setRejected([])}
            >
              <Icon name="x" />
            </Button>
          </div>
          <ul className="mt-1 flex max-h-40 flex-col gap-1.5 overflow-y-auto">
            {rejected.map((r, i) => (
              <li key={`${r.name}-${i}`} className="min-w-0 text-xs">
                <span className="block truncate font-bold" title={r.name}>
                  {r.name}
                </span>
                <span className="text-muted-foreground">{r.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
