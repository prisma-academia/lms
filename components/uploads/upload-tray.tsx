"use client";

import { usePathname } from "next/navigation";
import Link from "next/link";
import { ProgressBar } from "@/components/ui/progress-bar";
import { Icon } from "@/components/icon";
import { formatBytes } from "@/lib/media/format";
import { useUploads } from "@/lib/client/uploads/use-uploads";

/**
 * Collapsed dock shown on any page other than the library itself — the queue
 * lives on /admin/library, so duplicating it there would be two progress bars
 * for the same work.
 *
 * It stays up while anything needs a hand (failed, paused, waiting for its
 * file), not only while bytes move: hiding at zero active made a failed upload
 * invisible everywhere outside the library.
 */
export function UploadTray() {
  const pathname = usePathname();
  const { totalBytes, sentBytes, activeCount, attentionCount } = useUploads();

  if (pathname?.startsWith("/admin/library")) return null;
  if (activeCount === 0 && attentionCount === 0) return null;

  const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 0;
  const label =
    activeCount > 0
      ? `Uploading ${activeCount} file${activeCount === 1 ? "" : "s"}`
      : `${attentionCount} upload${attentionCount === 1 ? " needs" : "s need"} attention`;
  const detail =
    activeCount > 0 && attentionCount > 0
      ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention`
      : "";

  return (
    <div className="safe-b fixed bottom-4 right-4 z-40 w-72 max-w-[calc(100vw-2rem)] rounded-[12px] border-2 border-border bg-card p-3 shadow-lg">
      <Link
        href="/admin/library?tab=uploads"
        aria-label={`${label}${detail}. Open the upload queue.`}
        className="flex items-center gap-2 rounded-[8px] outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <Icon
          name={activeCount > 0 ? "upload" : "alert-triangle"}
          className="size-4 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate text-sm font-bold">{label}</span>
        <Icon name="chevron-right" className="size-4 shrink-0 text-muted-foreground" />
      </Link>
      <div className="mt-2">
        <ProgressBar
          value={pct}
          size="sm"
          color={activeCount > 0 ? "var(--info)" : "var(--warning)"}
          label="Upload progress"
        />
      </div>
      <p className="num mt-1 text-xs text-muted-foreground">
        {formatBytes(sentBytes)} of {formatBytes(totalBytes)} · {pct}%{detail}
      </p>
    </div>
  );
}
