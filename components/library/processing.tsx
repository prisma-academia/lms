"use client";

import { useEffect, useRef, useState } from "react";
import { apiGet, apiPost } from "@/lib/client/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import type { LibraryItemView } from "./types";

/**
 * Media-worker state in the admin library (docs/media-pipeline.md).
 *
 * Video is converted to an adaptive HLS ladder after upload; until then it
 * plays from the original (when browsers can) or shows "preparing". Staff need
 * to see that state, how far along it is, and a way out when it fails.
 */

type StatusPatch = Pick<
  LibraryItemView,
  "id" | "processingStatus" | "processingProgress" | "processingError" | "durationSeconds" | "width" | "height" | "thumbUrl"
>;

const POLL_MS = 5000;

export function isProcessing(item: Pick<LibraryItemView, "processingStatus">): boolean {
  return item.processingStatus === "QUEUED" || item.processingStatus === "PROCESSING";
}

/**
 * Poll the status of items that are queued or processing; hands back patches
 * as they change. Stops by itself when nothing is in flight.
 */
export function useProcessingPoll(items: LibraryItemView[], onUpdate: (patch: StatusPatch) => void) {
  const onUpdateRef = useRef(onUpdate);
  useEffect(() => {
    onUpdateRef.current = onUpdate;
  });
  const ids = items.filter(isProcessing).map((i) => i.id).sort().join(",");

  useEffect(() => {
    if (!ids) return;
    let cancelled = false;
    const t = setInterval(async () => {
      if (document.visibilityState !== "visible") return;
      const res = await apiGet<{ items: StatusPatch[] }>(`/api/tenant/library/status?ids=${encodeURIComponent(ids)}`);
      if (cancelled || !res.data) return;
      for (const p of res.data.items) onUpdateRef.current(p);
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [ids]);
}

/** Small overlay badge for cards and thumbnails. Nothing for NONE/READY. */
export function ProcessingBadge({ item }: { item: Pick<LibraryItemView, "processingStatus" | "processingProgress"> }) {
  if (item.processingStatus === "QUEUED") return <Badge color="var(--info)">Queued</Badge>;
  if (item.processingStatus === "PROCESSING") {
    return (
      <Badge color="var(--info)">
        <span className="num">Processing{item.processingProgress != null ? ` ${item.processingProgress}%` : "…"}</span>
      </Badge>
    );
  }
  if (item.processingStatus === "FAILED") return <Badge color="var(--destructive)">Processing failed</Badge>;
  return null;
}

/**
 * Drawer section: what processing means for this item, progress, and the
 * Retry / Prepare action.
 */
export function ProcessingPanel({
  item,
  canWrite,
  onChanged,
}: {
  item: LibraryItemView;
  canWrite: boolean;
  onChanged: (patch: Partial<LibraryItemView>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (item.mediaKind !== "VIDEO" && item.mediaKind !== "AUDIO") return null;

  const status = item.processingStatus ?? "NONE";
  const video = item.mediaKind === "VIDEO";

  async function process() {
    setBusy(true);
    setError(null);
    const res = await apiPost<{ processingStatus: "QUEUED" }>(`/api/tenant/library/${item.id}/process`, {});
    setBusy(false);
    if (res.error) return setError(res.error.message);
    onChanged({ processingStatus: "QUEUED", processingProgress: null, processingError: null });
  }

  const text =
    status === "READY"
      ? video
        ? "Ready to stream in 720p, 480p and 360p (lower for smaller sources). Learners get the quality that suits their connection."
        : "Analysed: length and waveform are ready."
      : status === "QUEUED"
        ? "Waiting to be converted. Learners can already play it if their browser supports the original format."
        : status === "PROCESSING"
          ? `Converting${item.processingProgress != null ? ` — ${item.processingProgress}%` : "…"} Learners can already play it if their browser supports the original format.`
          : status === "FAILED"
            ? `Conversion failed${item.processingError ? `: ${item.processingError}` : "."} Learners only see it if their browser can play the original.`
            : video
              ? "Not yet prepared for streaming. Prepare it so it plays smoothly on any connection and in every browser."
              : "Not yet analysed.";

  return (
    <div className="rounded-[10px] border-2 border-border bg-background p-3" role="status">
      <div className="flex items-center gap-2">
        <Icon name={video ? "video" : "audio"} className="size-4" aria-hidden />
        <span className="text-sm font-bold">{video ? "Streaming" : "Audio analysis"}</span>
        <span className="ml-auto">
          {status === "READY" ? <Badge color="var(--success)">Ready</Badge> : <ProcessingBadge item={item} />}
        </span>
      </div>
      {status === "PROCESSING" && item.processingProgress != null ? (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-primary transition-[width]" style={{ width: `${item.processingProgress}%` }} />
        </div>
      ) : null}
      <p className="mt-2 text-xs text-muted-foreground">{text}</p>
      {error ? <p role="alert" className="mt-1 text-xs font-bold text-destructive">{error}</p> : null}
      {canWrite && (status === "FAILED" || status === "NONE" || status === "READY") ? (
        <Button type="button" size="sm" variant="outline" className="mt-2" onClick={process} disabled={busy}>
          <Icon name="refresh" aria-hidden />
          {busy ? "Queuing…" : status === "FAILED" ? "Retry processing" : status === "READY" ? "Reprocess" : video ? "Prepare for streaming" : "Analyse"}
        </Button>
      ) : null}
    </div>
  );
}
