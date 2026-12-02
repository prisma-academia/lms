"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icon";
import { cn } from "@/lib/utils";
import { formatDuration } from "@/lib/media/format";
import { Waveform } from "./waveform";
import { useWatchTracker, shouldOfferResume } from "../use-watch-tracker";
import { displayTitle, type MediaPayload } from "../types";

const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];

export function AudioPlayer({
  payload,
  onWatchedFraction,
  onUnavailable,
}: {
  payload: MediaPayload;
  /** Server-confirmed listened share, 0..1. Only the lesson gate passes it. */
  onWatchedFraction?: (fraction: number) => void;
  /** The file cannot be played at all. */
  onUnavailable?: () => void;
}) {
  const { item, playbackUrl, posterUrl, progress } = payload;
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(item.durationSeconds ?? 0);
  const [rate, setRate] = useState(1);
  const [resumeAt, setResumeAt] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  // Same watched-range tracking as video: listening, not scrubbing, counts.
  const tracker = useWatchTracker({
    progressUrl: payload.progressUrl ?? null,
    onState: (s) => onWatchedFraction?.(s.completed ? 1 : s.coveredFraction),
  });

  const toggle = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) void a.play().catch(() => {});
    else a.pause();
  }, []);

  const seekBy = useCallback((d: number) => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = Math.max(0, Math.min(a.duration || 0, a.currentTime + d));
  }, []);

  const seekTo = useCallback((t: number) => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = t;
    setTime(t);
  }, []);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = rate;
  }, [rate]);

  // Lock-screen and headset controls. ~20 lines for a real win on a phone.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: displayTitle(item),
      artist: item.folder?.name ?? undefined,
      artwork: posterUrl ? [{ src: posterUrl }] : undefined,
    });
    navigator.mediaSession.setActionHandler("play", () => void audioRef.current?.play());
    navigator.mediaSession.setActionHandler("pause", () => audioRef.current?.pause());
    navigator.mediaSession.setActionHandler("seekbackward", () => seekBy(-15));
    navigator.mediaSession.setActionHandler("seekforward", () => seekBy(15));
    return () => {
      navigator.mediaSession.setActionHandler("play", null);
      navigator.mediaSession.setActionHandler("pause", null);
      navigator.mediaSession.setActionHandler("seekbackward", null);
      navigator.mediaSession.setActionHandler("seekforward", null);
    };
  }, [item, posterUrl, seekBy]);

  if (!playbackUrl) return null;

  if (failed) {
    return (
      <div role="status" className="flex flex-col items-start gap-2 rounded-[14px] border-2 border-border bg-card p-4 shadow-sm">
        <p className="flex items-center gap-2 text-sm font-bold">
          <Icon name="alert-triangle" className="size-4" /> This audio couldn&apos;t be played.
        </p>
        <p className="text-sm text-muted-foreground">The link may have expired, or your browser can&apos;t play this format.</p>
        <span className="flex gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex min-h-10 items-center gap-2 rounded-[8px] bg-primary px-3 text-sm font-bold text-primary-foreground"
          >
            <Icon name="refresh" className="size-4" /> Reload
          </button>
          {payload.downloadUrl ? (
            <a href={payload.downloadUrl} className="inline-flex min-h-10 items-center gap-2 rounded-[8px] border-2 border-border px-3 text-sm font-bold">
              <Icon name="download" className="size-4" /> Download
            </a>
          ) : null}
        </span>
      </div>
    );
  }

  return (
    <div className="rounded-[14px] border-2 border-border bg-card p-4 shadow-sm">
      <audio
        ref={audioRef}
        src={playbackUrl}
        preload="metadata"
        onPlay={(e) => {
          setPlaying(true);
          const a = e.currentTarget;
          tracker.onTime(a.currentTime, true, a.playbackRate, a.duration);
        }}
        onPause={(e) => {
          setPlaying(false);
          const a = e.currentTarget;
          tracker.onTime(a.currentTime, false, a.playbackRate, a.duration);
          tracker.flush();
        }}
        onSeeking={() => tracker.onSeek()}
        onError={() => {
          setFailed(true);
          tracker.markUnavailable();
          onUnavailable?.();
        }}
        onLoadedMetadata={(e) => {
          const a = e.currentTarget;
          setDuration(a.duration || item.durationSeconds || 0);
          a.playbackRate = rate;
          if (shouldOfferResume(progress?.positionSeconds, a.duration || item.durationSeconds)) {
            setResumeAt(progress!.positionSeconds);
          }
        }}
        onTimeUpdate={(e) => {
          const a = e.currentTarget;
          setTime(a.currentTime);
          tracker.onTime(a.currentTime, !a.paused && !a.seeking, a.playbackRate, a.duration);
        }}
        onEnded={(e) => {
          setPlaying(false);
          const a = e.currentTarget;
          tracker.onTime(a.currentTime, false, a.playbackRate, a.duration);
          tracker.flush();
        }}
      />

      {resumeAt != null ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-[8px] border-2 border-border bg-background px-3 py-2">
          <span className="num text-sm font-bold">Resume from {formatDuration(resumeAt)}?</span>
          <button
            type="button"
            className="min-h-8 rounded-[6px] bg-primary px-2.5 py-1 text-xs font-bold text-primary-foreground [touch-action:manipulation] outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => {
              seekTo(resumeAt);
              setResumeAt(null);
              void audioRef.current?.play().catch(() => {});
            }}
          >
            Resume
          </button>
          <button
            type="button"
            className="min-h-8 rounded-[6px] px-1.5 text-xs font-bold text-muted-foreground hover:text-foreground [touch-action:manipulation] outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => setResumeAt(null)}
          >
            Start over
          </button>
        </div>
      ) : null}

      <Waveform peaks={item.peaks} currentTime={time} duration={duration} onSeek={seekTo} />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label="Back 15 seconds"
          onClick={() => seekBy(-15)}
          className="flex size-11 items-center justify-center rounded-[8px] border-2 border-border bg-card sm:size-9"
        >
          <Icon name="rewind-15" />
        </button>
        <button
          type="button"
          aria-label={playing ? "Pause" : "Play"}
          onClick={toggle}
          className="flex size-12 items-center justify-center rounded-full border-2 border-border bg-primary text-primary-foreground shadow-sm transition-transform hover:-translate-y-px active:translate-y-px"
        >
          <Icon name={playing ? "pause" : "play"} className="size-5" />
        </button>
        <button
          type="button"
          aria-label="Forward 15 seconds"
          onClick={() => seekBy(15)}
          className="flex size-11 items-center justify-center rounded-[8px] border-2 border-border bg-card sm:size-9"
        >
          <Icon name="forward-15" />
        </button>

        <span className="num text-sm font-bold tabular-nums">
          {formatDuration(time)} / {formatDuration(duration)}
        </span>

        <button
          type="button"
          onClick={() => setRate((r) => RATES[(RATES.indexOf(r) + 1) % RATES.length])}
          aria-label={`Playback speed ${rate}x`}
          className={cn(
            "num ml-auto rounded-[8px] border-2 border-border bg-card px-2.5 py-1.5 text-sm font-bold",
            rate !== 1 && "bg-primary text-primary-foreground"
          )}
        >
          {rate}×
        </button>
      </div>
    </div>
  );
}
