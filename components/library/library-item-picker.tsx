"use client";

import { useEffect, useRef, useState } from "react";
import { apiGet } from "@/lib/client/api";
import { useUploadManager, useUploads } from "@/lib/client/uploads/use-uploads";
import { ACCEPT_ATTRIBUTE, screenFiles } from "@/lib/client/uploads/validate";
import { UploadRow } from "@/components/uploads/upload-row";
import { Segmented } from "@/components/ui/segmented";
import { TextInput } from "@/components/form-field";
import { Icon } from "@/components/icon";
import { cn } from "@/lib/utils";
import { formatBytes, formatDuration } from "@/lib/media/format";
import { MEDIA_KIND_LABEL } from "@/lib/media/kind";
import { MediaThumb } from "./media-card";
import { ProcessingBadge, useProcessingPoll } from "./processing";
import type { LibraryItemView } from "./types";

/**
 * Pick (or upload) the library file a FILE lesson plays.
 *
 * Replaces a bare <select> of names capped at 500 items: authors search the
 * whole library, see what each file is (thumbnail, kind, length, whether the
 * video is still being prepared), and can upload a new file without leaving
 * the lesson — it is selected automatically once it lands.
 */

type Kind = "all" | "VIDEO" | "AUDIO" | "PDF" | "IMAGE" | "DOC";

const KIND_OPTIONS: { value: Kind; label: string }[] = [
  { value: "all", label: "All" },
  { value: "VIDEO", label: "Video" },
  { value: "AUDIO", label: "Audio" },
  { value: "PDF", label: "PDF" },
  { value: "DOC", label: "Docs" },
];

export type PickedLibraryItem = Pick<
  LibraryItemView,
  "id" | "name" | "title" | "mediaKind" | "durationSeconds" | "processingStatus"
>;

export function LibraryItemPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (item: PickedLibraryItem | null) => void;
}) {
  const [mode, setMode] = useState<"pick" | "upload">("pick");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [items, setItems] = useState<LibraryItemView[]>([]);
  const [selectedItem, setSelectedItem] = useState<LibraryItemView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Debounced search across the whole library.
  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(async () => {
      setLoading(true);
      const params = new URLSearchParams({ take: "30", sort: "recent" });
      if (q.trim()) params.set("q", q.trim());
      if (kind !== "all") params.set("kind", kind);
      const res = await apiGet<LibraryItemView[]>(`/api/tenant/library?${params}`);
      if (cancelled) return;
      setLoading(false);
      if (res.error) return setError(res.error.message);
      setError(null);
      setItems(res.data ?? []);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q, kind]);

  // The current choice, even when it is not on the visible page of results.
  useEffect(() => {
    if (!value || selectedItem?.id === value) return;
    const hit = items.find((i) => i.id === value);
    if (hit) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSelectedItem(hit);
      return;
    }
    let cancelled = false;
    void apiGet<LibraryItemView[]>(`/api/tenant/library?ids=${encodeURIComponent(value)}`).then((res) => {
      if (!cancelled) setSelectedItem(res.data?.[0] ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [value, items, selectedItem?.id]);

  useProcessingPoll(selectedItem ? [selectedItem, ...items] : items, (patch) => {
    setItems((prev) => prev.map((i) => (i.id === patch.id ? { ...i, ...patch } : i)));
    setSelectedItem((s) => (s && s.id === patch.id ? { ...s, ...patch } : s));
  });

  function choose(item: LibraryItemView) {
    setSelectedItem(item);
    onChange(item);
  }

  return (
    <div className="flex flex-col gap-2">
      {selectedItem && value === selectedItem.id ? <Selected item={selectedItem} onClear={() => onChange(null)} /> : null}

      <Segmented
        ariaLabel="Choose or upload"
        value={mode}
        onChange={(m: "pick" | "upload") => setMode(m)}
        options={[
          { value: "pick", label: "Choose from library" },
          { value: "upload", label: "Upload new" },
        ]}
      />

      {mode === "upload" ? (
        <InlineUpload
          onDone={(item) => {
            choose(item);
            setItems((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
            setMode("pick");
          }}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              aria-label="Search the library"
              placeholder="Search files…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="min-w-0 flex-1"
            />
            <Segmented ariaLabel="File type" value={kind} onChange={(k: Kind) => setKind(k)} options={KIND_OPTIONS} />
          </div>
          {error ? (
            <p role="alert" className="text-xs font-bold text-destructive">
              {error}
            </p>
          ) : null}
          <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto rounded-[10px] border-2 border-border p-1" aria-busy={loading}>
            {items.length === 0 && !loading ? (
              <li className="p-3 text-xs text-muted-foreground">
                {q || kind !== "all" ? "No files match." : "The library is empty — upload a file with “Upload new”."}
              </li>
            ) : null}
            {items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => choose(item)}
                  aria-pressed={item.id === value}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-[8px] p-1.5 text-left outline-none focus-visible:outline-[3px] focus-visible:outline-ring",
                    item.id === value ? "bg-primary/15 ring-2 ring-primary" : "hover:bg-accent"
                  )}
                >
                  <MediaThumb item={item} className="h-10 w-14 shrink-0 [&_span]:hidden" />
                  <ItemText item={item} />
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ItemText({ item }: { item: LibraryItemView }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-bold">{item.title || item.name}</span>
      <span className="num flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {MEDIA_KIND_LABEL[item.mediaKind]}
        {item.durationSeconds ? ` · ${formatDuration(item.durationSeconds)}` : ""} · {formatBytes(item.sizeBytes)}
        <ProcessingBadge item={item} />
      </span>
    </span>
  );
}

function Selected({ item, onClear }: { item: LibraryItemView; onClear: () => void }) {
  return (
    <div className="flex items-center gap-2 rounded-[10px] border-2 border-primary bg-card p-2">
      <MediaThumb item={item} className="h-12 w-16 shrink-0" />
      <ItemText item={item} />
      <button
        type="button"
        onClick={onClear}
        aria-label="Clear the selected file"
        className="flex size-8 items-center justify-center rounded-[6px] hover:bg-accent"
      >
        <Icon name="x" className="size-4" />
      </button>
    </div>
  );
}

/** Upload one file into the library and hand it back once it has landed. */
function InlineUpload({ onDone }: { onDone: (item: LibraryItemView) => void }) {
  const manager = useUploadManager();
  const { tasks } = useUploads();
  const [taskId, setTaskId] = useState<string | null>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });

  const task = taskId ? tasks.find((t) => t.id === taskId) ?? null : null;

  // When our upload commits, fetch its row (with thumb URL) and select it.
  useEffect(
    () =>
      manager.onItemCreated(async (itemId) => {
        const mine = taskId && manager.getSnapshot().tasks.find((t) => t.id === taskId)?.itemId === itemId;
        if (!mine) return;
        const res = await apiGet<LibraryItemView[]>(`/api/tenant/library?ids=${encodeURIComponent(itemId)}`);
        const item = res.data?.[0];
        if (item) onDoneRef.current(item);
      }),
    [manager, taskId]
  );

  function pick(file: File | undefined) {
    if (!file) return;
    const { accepted, rejected: bad } = screenFiles([{ file }]);
    if (bad.length) {
      setRejected(`${bad[0].name}: ${bad[0].reason}`);
      return;
    }
    setRejected(null);
    const [id] = manager.add([{ file: accepted[0].file, contentType: accepted[0].contentType }]);
    setTaskId(id ?? null);
  }

  return (
    <div className="flex flex-col gap-2">
      {!task ? (
        <label className="flex cursor-pointer flex-col items-center gap-1.5 rounded-[10px] border-2 border-dashed border-border p-5 text-center hover:bg-accent">
          <Icon name="upload" className="size-6" />
          <span className="text-sm font-bold">Choose a file to upload</span>
          <span className="text-xs text-muted-foreground">
            Video, audio, PDF or documents, up to 2 GB. Videos are converted for smooth streaming after upload.
          </span>
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPT_ATTRIBUTE}
            className="sr-only"
            onChange={(e) => pick(e.target.files?.[0])}
          />
        </label>
      ) : (
        <UploadRow task={task} folders={[]} tags={[]} onTagCreated={() => {}} />
      )}
      {rejected ? (
        <p role="alert" className="text-xs font-bold text-destructive">
          {rejected}
        </p>
      ) : null}
      {task ? (
        <p className="text-xs text-muted-foreground">
          You can save the lesson once the upload finishes; it keeps uploading if you close this dialog (see Library →
          Uploads).
        </p>
      ) : null}
    </div>
  );
}
