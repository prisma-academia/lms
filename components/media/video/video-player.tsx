"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icon";
import { cn } from "@/lib/utils";
import { formatDuration } from "@/lib/media/format";
import { apiGet } from "@/lib/client/api";
import { ScrubBar } from "./scrub-bar";
import { useMediaKeys } from "./use-media-keys";
import { useMediaSource, type FatalKind } from "./use-media-source";
import { useWatchTracker, shouldOfferResume } from "../use-watch-tracker";
import { displayTitle, type MediaPayload } from "../types";

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const RATE_KEY = "mt-player-rate";
const CAPTIONS_KEY = "mt-player-captions";
/** Buffering longer than this offers a lower quality. */
const STALL_HINT_MS = 12_000;
/** How often a still-processing video checks whether its stream is ready. */
const PROCESSING_POLL_MS = 10_000;
/** At most one automatic recovery (fresh URLs) per this window. */
const AUTO_RECOVER_WINDOW_MS = 60_000;

type Failure = { kind: FatalKind; detail: string };

/**
 * The library / lesson video player.
 *
 * Sources (see use-media-source.ts): the media-worker's adaptive HLS ladder
 * when it is ready, otherwise the original file progressively, otherwise a
 * "preparing" state that polls until the stream exists.
 *
 * Every URL in the payload is signed and short-lived. When one lapses mid-
 * session — a long lecture, a laptop that slept — the next fetch fails; the
 * player then asks `payload.refreshUrl` for fresh URLs and re-attaches at the
 * same position, so the learner sees a brief spinner instead of an error.
 * Only a failure that survives a refresh is shown, with a Try again button.
 *
 * Watch progress goes through useWatchTracker: real watched stretches, judged
 * by the server. `onWatchedFraction` receives the server's verdict (covered
 * share, or 1 once completed) — never the raw playhead.
 */
export function VideoPlayer({
  payload: initialPayload,
  autoPlay,
  compact,
  onWatchedFraction,
  onUnavailable,
}: {
  payload: MediaPayload;
  autoPlay?: boolean;
  compact?: boolean;
  /** Server-confirmed watched share, 0..1. Only the lesson gate passes it. */
  onWatchedFraction?: (fraction: number) => void;
  /** The video cannot be played at all (after recovery was attempted). */
  onUnavailable?: () => void;
}) {
  // Own copy, because refreshes replace it. A parent re-render with the SAME
  // item (a course refetch after "Mark complete") must not restart playback,
  // so only a different item resets it.
  const [payload, setPayload] = useState(initialPayload);
  const [seenItemId, setSeenItemId] = useState(initialPayload.item.id);
  if (initialPayload.item.id !== seenItemId) {
    setSeenItemId(initialPayload.item.id);
    setPayload(initialPayload);
  }

  const { item, posterUrl, tracks = [], progress, processing } = payload;
  const hlsUrl = payload.stream?.hlsUrl ?? null;
  const progressiveUrl = payload.playbackUrl;
  const hasSource = !!(hlsUrl || progressiveUrl);
  const isAdmin = payload.access.state === "open" && payload.access.via === "admin";

  const wrapRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const settingsRef = useRef<HTMLSpanElement>(null);

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(item.durationSeconds ?? 0);
  const [buffered, setBuffered] = useState<{ start: number; end: number }[]>([]);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [captionLang, setCaptionLang] = useState<string | null>(null);
  const [cue, setCue] = useState<string>("");
  const [helpOpen, setHelpOpen] = useState(false);
  // Offered up front when the server knows the length: iOS loads no metadata
  // until play, so waiting for it meant the prompt came after playback began.
  const [resumeAt, setResumeAt] = useState<number | null>(() =>
    shouldOfferResume(progress?.positionSeconds, item.durationSeconds) ? progress!.positionSeconds : null
  );
  const resumeDecided = useRef(resumeAt != null || !progress?.positionSeconds);
  const [waiting, setWaiting] = useState(false);
  const [stallHint, setStallHint] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [startAt, setStartAt] = useState<number | null>(null);

  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stallTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const playAfterRecover = useRef(false);
  const lastRecoverAt = useRef(0);
  const lastPointer = useRef<string>("mouse");
  const reportedUnavailable = useRef(false);

  const tracker = useWatchTracker({
    progressUrl: payload.progressUrl ?? null,
    onState: (s) => onWatchedFraction?.(s.completed ? 1 : s.coveredFraction),
  });

  // --- recovery ---------------------------------------------------------------

  const refresh = useCallback(
    async (opts: { keepPlaying: boolean }): Promise<boolean> => {
      if (!payload.refreshUrl) return false;
      const res = await apiGet<MediaPayload>(payload.refreshUrl);
      if (!res.data) return false;
      const v = videoRef.current;
      setStartAt(v && v.currentTime > 0 ? v.currentTime : null);
      playAfterRecover.current = opts.keepPlaying;
      setPayload(res.data);
      return !!(res.data.stream?.hlsUrl || res.data.playbackUrl);
    },
    [payload.refreshUrl]
  );

  const reportUnavailable = useCallback(() => {
    if (reportedUnavailable.current) return;
    reportedUnavailable.current = true;
    tracker.markUnavailable();
    onUnavailable?.();
  }, [tracker, onUnavailable]);

  const onFatal = useCallback(
    (kind: FatalKind, detail: string) => {
      const v = videoRef.current;
      const wasPlaying = !!v && !v.paused;
      const now = Date.now();
      // Expired signed URLs and tokens look like network/format errors. One
      // automatic refresh per minute separates "stale" from "broken".
      if (payload.refreshUrl && now - lastRecoverAt.current > AUTO_RECOVER_WINDOW_MS) {
        lastRecoverAt.current = now;
        setRecovering(true);
        void refresh({ keepPlaying: wasPlaying })
          .then((ok) => {
            if (!ok) {
              setFailure({ kind, detail });
              reportUnavailable();
            }
          })
          .finally(() => setRecovering(false));
        return;
      }
      setFailure({ kind, detail });
      setWaiting(false);
      reportUnavailable();
    },
    [payload.refreshUrl, refresh, reportUnavailable]
  );

  const { mode, levels, selected, playingHeight, selectLevel } = useMediaSource(videoRef, {
    hlsUrl: failure ? null : hlsUrl,
    progressiveUrl: failure ? null : progressiveUrl,
    startAt,
    onFatal,
  });

  const retry = useCallback(() => {
    lastRecoverAt.current = Date.now();
    setFailure(null);
    setRecovering(true);
    void refresh({ keepPlaying: true })
      .then((ok) => {
        if (!ok) setFailure({ kind: "network", detail: "Still unavailable." });
      })
      .finally(() => setRecovering(false));
  }, [refresh]);

  // Back from a sleeping laptop or a long-hidden tab with expired URLs:
  // refresh quietly before the learner presses play and hits an error.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !payload.expiresAt) return;
      if (Date.parse(payload.expiresAt) - Date.now() > 60_000) return;
      const v = videoRef.current;
      if (v && !v.paused) return; // still streaming fine from its buffer
      void refresh({ keepPlaying: false });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [payload.expiresAt, refresh]);

  // Still processing and nothing playable yet: poll until the stream exists.
  const preparing =
    !hasSource && (processing?.status === "QUEUED" || processing?.status === "PROCESSING");
  useEffect(() => {
    if (!preparing || !payload.refreshUrl) return;
    const url = payload.refreshUrl;
    const t = setInterval(() => {
      void apiGet<MediaPayload>(url).then((res) => {
        if (res.data) setPayload(res.data);
      });
    }, PROCESSING_POLL_MS);
    return () => clearInterval(t);
  }, [preparing, payload.refreshUrl]);

  // Nothing will ever play here (unprocessable, or an unplayable original that
  // was never processed): the lesson gate must not wait on it.
  const dead = !hasSource && !preparing;
  useEffect(() => {
    if (dead) reportUnavailable();
  }, [dead, reportUnavailable]);

  // --- preferences ----------------------------------------------------------

  // Effects rather than lazy initialisers: localStorage does not exist during
  // SSR, and reading it in render would trip a hydration mismatch.
  useEffect(() => {
    const saved = Number(localStorage.getItem(RATE_KEY));
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (saved && RATES.includes(saved)) setRate(saved);
  }, []);
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
    localStorage.setItem(RATE_KEY, String(rate));
  }, [rate]);

  const trackKey = tracks.map((t) => t.srclang).join(",");
  useEffect(() => {
    if (tracks.length === 0) return;
    const pref = localStorage.getItem(CAPTIONS_KEY);
    const initial =
      pref === "off"
        ? null
        : (tracks.find((t) => t.srclang === pref)?.srclang ?? tracks.find((t) => t.default)?.srclang ?? null);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCaptionLang(initial);
    // Only when the set of tracks changes, not on every refresh of their URLs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey]);

  // --- controls -------------------------------------------------------------

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  }, []);

  const seekTo = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (v.readyState < 1) {
      // No metadata yet (iOS before first play): apply once it arrives.
      pendingSeek.current = t;
      return;
    }
    v.currentTime = Math.max(0, Math.min(v.duration || t, t));
    setTime(v.currentTime);
  }, []);

  const seekBy = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + delta));
  }, []);

  const adjustVolume = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    const next = Math.max(0, Math.min(1, v.volume + delta));
    v.volume = next;
    setVolume(next);
    if (next > 0) {
      v.muted = false;
      setMuted(false);
    }
  }, []);

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const wrap = wrapRef.current;
    const v = videoRef.current;
    if (!wrap) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    if (wrap.requestFullscreen) {
      void wrap.requestFullscreen().catch(() => {});
      return;
    }
    // iOS Safari fullscreens only the <video> itself, with Apple's native
    // controls. Captions are switched to native rendering for that (below).
    const webkitVideo = v as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    webkitVideo?.webkitEnterFullscreen?.();
  }, []);

  const setCaptions = useCallback((lang: string | null) => {
    setCaptionLang(lang);
    try {
      localStorage.setItem(CAPTIONS_KEY, lang ?? "off");
    } catch {}
  }, []);

  const toggleCaptions = useCallback(() => {
    if (tracks.length === 0) return;
    setCaptions(captionLang ? null : (tracks.find((t) => t.default)?.srclang ?? tracks[0].srclang));
  }, [tracks, captionLang, setCaptions]);

  const togglePip = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    else void v.requestPictureInPicture?.().catch(() => {});
  }, []);

  const cycleRate = useCallback((dir: 1 | -1) => {
    setRate((r) => RATES[Math.max(0, Math.min(RATES.length - 1, RATES.indexOf(r) + dir))] ?? r);
  }, []);

  useMediaKeys(wrapRef, {
    togglePlay,
    seekBy,
    seekToFraction: (f) => seekTo((videoRef.current?.duration || duration) * f),
    adjustVolume,
    toggleMute,
    toggleFullscreen,
    toggleCaptions,
    togglePip,
    cycleRate,
    showHelp: () => setHelpOpen((v) => !v),
  });

  // Captions: one track active at a time. Rendered by us ("hidden" keeps cues
  // firing and exposed to AT) so the control bar can't cover them — except in
  // iOS native fullscreen, where our overlay doesn't exist and the browser
  // must draw them ("showing").
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const list = v.textTracks;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const active = captionLang != null && t.language === captionLang;
      t.mode = active ? (nativeFullscreen ? "showing" : "hidden") : "disabled";
      t.oncuechange = active
        ? () => {
            const c = t.activeCues?.[0] as VTTCue | undefined;
            setCue(c?.text ?? "");
          }
        : null;
    }
  }, [captionLang, nativeFullscreen, trackKey, mode]);

  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const begin = () => {
      setNativeFullscreen(true);
      setFullscreen(true);
    };
    const end = () => {
      setNativeFullscreen(false);
      setFullscreen(false);
    };
    v.addEventListener("webkitbeginfullscreen", begin);
    v.addEventListener("webkitendfullscreen", end);
    return () => {
      v.removeEventListener("webkitbeginfullscreen", begin);
      v.removeEventListener("webkitendfullscreen", end);
    };
  }, []);

  // Close the settings menu on any outside press.
  useEffect(() => {
    if (!settingsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!settingsRef.current?.contains(e.target as Node)) setSettingsOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [settingsOpen]);

  // Lock-screen, headset and OS media controls.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !hasSource) return;
    const ms = navigator.mediaSession;
    ms.metadata = new MediaMetadata({
      title: displayTitle(item),
      artwork: posterUrl ? [{ src: posterUrl }] : undefined,
    });
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ["play", () => void videoRef.current?.play().catch(() => {})],
      ["pause", () => videoRef.current?.pause()],
      ["seekbackward", () => seekBy(-10)],
      ["seekforward", () => seekBy(10)],
      ["seekto", (d) => d.seekTime != null && seekTo(d.seekTime)],
    ];
    for (const [action, fn] of handlers) {
      try {
        ms.setActionHandler(action, fn);
      } catch {}
    }
    return () => {
      for (const [action] of handlers) {
        try {
          ms.setActionHandler(action, null);
        } catch {}
      }
    };
  }, [item, posterUrl, hasSource, seekBy, seekTo]);

  // Auto-hide the control bar during playback; reveal on any pointer activity.
  const nudgeControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && !settingsOpen) setControlsVisible(false);
    }, 3000);
  }, [settingsOpen]);

  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (stallTimer.current) clearTimeout(stallTimer.current);
    },
    []
  );

  function readBuffered(v: HTMLVideoElement) {
    const out: { start: number; end: number }[] = [];
    for (let i = 0; i < v.buffered.length; i++) {
      out.push({ start: v.buffered.start(i), end: v.buffered.end(i) });
    }
    setBuffered(out);
  }

  const lowest = levels.length > 1 ? levels[levels.length - 1] : null;

  // --- states without a playable source -----------------------------------

  if (!hasSource) {
    const failed = processing?.status === "FAILED";
    return (
      <StatusPanel posterUrl={posterUrl} compact={compact}>
        {preparing ? (
          <>
            <span className="size-9 animate-spin rounded-full border-4 border-white/30 border-t-white" aria-hidden />
            <p className="font-heading text-base">Preparing this video…</p>
            <p className="text-sm text-white/80">
              {processing?.status === "PROCESSING" && processing.progress != null
                ? `Converting for smooth streaming — ${processing.progress}%`
                : "It was just uploaded and is queued for conversion. This page updates by itself."}
            </p>
          </>
        ) : (
          <>
            <Icon name="alert-triangle" className="size-8" />
            <p className="font-heading text-base">
              {failed ? "This video couldn't be prepared for streaming." : "This video can't be played in the browser."}
            </p>
            <p className="max-w-md text-sm text-white/80">
              {isAdmin && processing?.error
                ? `Reason: ${processing.error} Re-export it as MP4 (H.264) and upload it again, or use Retry processing in the library.`
                : "Ask your instructor to re-upload it."}
            </p>
            {payload.downloadUrl ? (
              <a
                href={payload.downloadUrl}
                className="mt-1 inline-flex min-h-10 items-center gap-2 rounded-[8px] border-2 border-white px-3 text-sm font-bold"
              >
                <Icon name="download" className="size-4" /> Download instead
              </a>
            ) : null}
          </>
        )}
      </StatusPanel>
    );
  }

  return (
    <div
      ref={wrapRef}
      tabIndex={0}
      onMouseMove={nudgeControls}
      onPointerDown={(e) => {
        lastPointer.current = e.pointerType;
        nudgeControls();
      }}
      className={cn(
        "group relative overflow-hidden rounded-[14px] border-2 border-border bg-black outline-none",
        "focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring",
        compact ? "aspect-video" : "aspect-video w-full"
      )}
    >
      <video
        ref={videoRef}
        poster={posterUrl ?? undefined}
        playsInline
        autoPlay={autoPlay}
        preload="metadata"
        crossOrigin="anonymous"
        className="size-full bg-black"
        onClick={() => {
          // On touch, the first tap reveals the controls instead of pausing —
          // otherwise there is no way to reach them without stopping playback.
          if (lastPointer.current === "touch" && !controlsVisible) {
            nudgeControls();
            return;
          }
          togglePlay();
        }}
        onPlay={(e) => {
          setPlaying(true);
          nudgeControls();
          if (!resumeDecided.current) resumeDecided.current = true;
          const v = e.currentTarget;
          tracker.onTime(v.currentTime, true, v.playbackRate, v.duration);
        }}
        onPause={(e) => {
          setPlaying(false);
          setControlsVisible(true);
          const v = e.currentTarget;
          tracker.onTime(v.currentTime, false, v.playbackRate, v.duration);
          tracker.flush();
        }}
        onSeeking={() => tracker.onSeek()}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          if (v.duration && Number.isFinite(v.duration)) setDuration(v.duration);
          v.playbackRate = rate;
          if (pendingSeek.current != null) {
            v.currentTime = pendingSeek.current;
            pendingSeek.current = null;
          }
          // Offer the resume rather than silently jumping — a video that starts
          // four minutes in with no explanation looks broken.
          if (!resumeDecided.current) {
            resumeDecided.current = true;
            if (shouldOfferResume(progress?.positionSeconds, v.duration || item.durationSeconds)) {
              setResumeAt(progress!.positionSeconds);
            }
          }
        }}
        onCanPlay={(e) => {
          if (playAfterRecover.current) {
            playAfterRecover.current = false;
            void e.currentTarget.play().catch(() => {});
          }
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          setTime(v.currentTime);
          tracker.onTime(v.currentTime, !v.paused && !v.seeking, v.playbackRate, v.duration);
        }}
        onProgress={(e) => readBuffered(e.currentTarget)}
        onWaiting={() => {
          setWaiting(true);
          if (stallTimer.current) clearTimeout(stallTimer.current);
          stallTimer.current = setTimeout(() => setStallHint(true), STALL_HINT_MS);
        }}
        onPlaying={() => {
          setWaiting(false);
          setStallHint(false);
          if (stallTimer.current) clearTimeout(stallTimer.current);
        }}
        onVolumeChange={(e) => {
          setVolume(e.currentTarget.volume);
          setMuted(e.currentTarget.muted);
        }}
        onEnded={(e) => {
          setPlaying(false);
          setControlsVisible(true);
          const v = e.currentTarget;
          tracker.onTime(v.currentTime, false, v.playbackRate, v.duration);
          tracker.flush();
        }}
      >
        {tracks.map((t) => (
          <track key={t.srclang + t.label} src={t.src} srcLang={t.srclang} label={t.label} kind={t.kind} />
        ))}
      </video>

      {(waiting || recovering) && !failure ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="size-10 animate-spin rounded-full border-4 border-white/30 border-t-white" />
        </div>
      ) : null}

      {stallHint && lowest && playingHeight != null && playingHeight > lowest.height && !failure ? (
        <div className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-[10px] border-2 border-border bg-card px-3 py-2 shadow-lg">
          <span className="text-sm font-bold">Slow connection?</span>
          <button
            type="button"
            className="min-h-8 rounded-[6px] bg-primary px-2.5 py-1 text-xs font-bold text-primary-foreground outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => {
              selectLevel(lowest.index);
              setStallHint(false);
            }}
          >
            Switch to {lowest.label}
          </button>
          <button
            type="button"
            aria-label="Dismiss"
            className="flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:text-foreground"
            onClick={() => setStallHint(false)}
          >
            <Icon name="x" className="size-4" />
          </button>
        </div>
      ) : null}

      {captionLang && cue && !nativeFullscreen ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 flex justify-center px-4 transition-[bottom]",
            controlsVisible ? "bottom-20" : "bottom-6"
          )}
        >
          <span className="max-w-[90%] whitespace-pre-line rounded-[6px] bg-black/80 px-3 py-1.5 text-center text-sm font-medium text-white sm:text-base">
            {cue}
          </span>
        </div>
      ) : null}

      {resumeAt != null && !failure ? (
        <div className="absolute bottom-20 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-[10px] border-2 border-border bg-card px-3 py-2 shadow-lg">
          <span className="num whitespace-nowrap text-sm font-bold">Resume from {formatDuration(resumeAt)}?</span>
          <button
            type="button"
            className="min-h-8 rounded-[6px] bg-primary px-2.5 py-1 text-xs font-bold text-primary-foreground [touch-action:manipulation] outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => {
              resumeDecided.current = true;
              seekTo(resumeAt);
              setResumeAt(null);
              void videoRef.current?.play().catch(() => {});
            }}
          >
            Resume
          </button>
          <button
            type="button"
            className="min-h-8 rounded-[6px] px-1.5 text-xs font-bold text-muted-foreground hover:text-foreground [touch-action:manipulation] outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => {
              resumeDecided.current = true;
              setResumeAt(null);
            }}
          >
            Start over
          </button>
        </div>
      ) : null}

      {failure ? (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-black/85 p-6 text-center text-white">
          <Icon name="alert-triangle" className="size-8" />
          <p className="font-heading text-base">This video couldn&apos;t be played.</p>
          <p className="max-w-md text-sm text-white/80">
            {failure.kind === "network"
              ? "The connection dropped or the link expired. Check your connection and try again."
              : failure.kind === "format"
                ? "Your browser can't play this file's format."
                : "Playback stopped unexpectedly."}
          </p>
          <div className="mt-1 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={retry}
              className="inline-flex min-h-10 items-center gap-2 rounded-[8px] bg-primary px-3 text-sm font-bold text-primary-foreground outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Icon name="refresh" className="size-4" /> Try again
            </button>
            {payload.downloadUrl ? (
              <a
                href={payload.downloadUrl}
                className="inline-flex min-h-10 items-center gap-2 rounded-[8px] border-2 border-white px-3 text-sm font-bold"
              >
                <Icon name="download" className="size-4" /> Download
              </a>
            ) : null}
          </div>
        </div>
      ) : null}

      {!playing && !waiting && !failure && !recovering ? (
        <button
          type="button"
          aria-label="Play"
          onClick={togglePlay}
          className="absolute inset-0 flex items-center justify-center"
        >
          <span className="flex size-16 items-center justify-center rounded-full border-2 border-white bg-black/60">
            <Icon name="play" className="size-7 translate-x-0.5 text-white" />
          </span>
        </button>
      ) : null}

      {/* Gradient, not a theme surface: a light card behind white controls over
          video is unreadable. Accents inside still use theme tokens. */}
      <div
        className={cn(
          "absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-3 pb-2 pt-8 transition-opacity",
          controlsVisible && !failure ? "opacity-100" : "pointer-events-none opacity-0"
        )}
      >
        <ScrubBar currentTime={time} duration={duration} buffered={buffered} onSeek={seekTo} />

        <div className="mt-1 flex items-center gap-1 text-white">
          <CtrlButton label={playing ? "Pause" : "Play"} onClick={togglePlay}>
            <Icon name={playing ? "pause" : "play"} />
          </CtrlButton>
          <CtrlButton label="Back 10 seconds" onClick={() => seekBy(-10)}>
            <SkipIcon direction="back" />
          </CtrlButton>
          <CtrlButton label="Forward 10 seconds" onClick={() => seekBy(10)}>
            <SkipIcon direction="forward" />
          </CtrlButton>

          <CtrlButton label={muted ? "Unmute" : "Mute"} onClick={toggleMute}>
            <Icon name={muted || volume === 0 ? "volume-x" : "volume"} />
          </CtrlButton>
          {/* Volume slider is desktop-only: phones have hardware volume and the
              OS owns it, so a slider here just steals space from the scrub bar. */}
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => adjustVolume(Number(e.target.value) - volume)}
            aria-label="Volume"
            className="hidden h-1 w-20 cursor-pointer accent-[var(--primary)] sm:block"
          />

          <span className="num ml-1 whitespace-nowrap text-xs font-bold tabular-nums">
            {formatDuration(time)} / {formatDuration(duration)}
          </span>

          <span className="ml-auto flex items-center gap-1">
            {tracks.length > 0 ? (
              <CtrlButton
                label={captionLang ? "Hide captions" : "Show captions"}
                pressed={!!captionLang}
                onClick={toggleCaptions}
              >
                <Icon name="captions" />
              </CtrlButton>
            ) : null}

            <span className="relative" ref={settingsRef}>
              <CtrlButton label="Settings" pressed={settingsOpen} onClick={() => setSettingsOpen((v) => !v)}>
                <Icon name="settings" />
              </CtrlButton>
              {settingsOpen ? (
                <span className="absolute bottom-full right-0 mb-2 flex max-h-72 w-48 flex-col overflow-y-auto rounded-[10px] border-2 border-border bg-card p-1 text-card-foreground shadow-lg">
                  <MenuHeading>Speed</MenuHeading>
                  <span className="grid grid-cols-4 gap-0.5">
                    {RATES.map((r) => (
                      <MenuOption key={r} active={r === rate} onClick={() => setRate(r)} compact>
                        {r}×
                      </MenuOption>
                    ))}
                  </span>

                  {levels.length > 1 ? (
                    <>
                      <MenuHeading>Quality</MenuHeading>
                      <MenuOption active={selected === -1} onClick={() => selectLevel(-1)}>
                        Auto{selected === -1 && playingHeight ? ` (${playingHeight}p)` : ""}
                      </MenuOption>
                      {levels.map((l) => (
                        <MenuOption key={l.index} active={selected === l.index} onClick={() => selectLevel(l.index)}>
                          {l.label}
                        </MenuOption>
                      ))}
                    </>
                  ) : null}

                  {tracks.length > 1 ? (
                    <>
                      <MenuHeading>Subtitles</MenuHeading>
                      <MenuOption active={captionLang == null} onClick={() => setCaptions(null)}>
                        Off
                      </MenuOption>
                      {tracks.map((t) => (
                        <MenuOption
                          key={t.srclang + t.label}
                          active={captionLang === t.srclang}
                          onClick={() => setCaptions(t.srclang)}
                        >
                          {t.label}
                        </MenuOption>
                      ))}
                    </>
                  ) : null}
                </span>
              ) : null}
            </span>

            {typeof document !== "undefined" && document.pictureInPictureEnabled ? (
              <CtrlButton label="Picture in picture" onClick={togglePip}>
                <Icon name="pip" />
              </CtrlButton>
            ) : null}

            <CtrlButton label={fullscreen ? "Exit fullscreen" : "Fullscreen"} onClick={toggleFullscreen}>
              <Icon name={fullscreen ? "minimize" : "maximize"} />
            </CtrlButton>
          </span>
        </div>
      </div>

      {helpOpen ? (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/80 p-4" onClick={() => setHelpOpen(false)}>
          <div className="max-w-sm rounded-[12px] border-2 border-border bg-card p-4">
            <h3 className="font-heading text-base">Keyboard shortcuts</h3>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              {[
                ["Space / K", "Play or pause"],
                ["← / →", "Back / forward 5s"],
                ["J / L", "Back / forward 10s"],
                ["↑ / ↓", "Volume"],
                ["0–9", "Jump to 0–90%"],
                ["M", "Mute"],
                ["C", "Captions"],
                ["F", "Fullscreen"],
                ["P", "Picture in picture"],
                [", / .", "Slower / faster"],
              ].map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="num font-bold">{k}</dt>
                  <dd className="text-muted-foreground">{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function StatusPanel({
  posterUrl,
  compact,
  children,
}: {
  posterUrl: string | null;
  compact?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "relative flex aspect-video items-center justify-center overflow-hidden rounded-[14px] border-2 border-border bg-black",
        !compact && "w-full"
      )}
    >
      {posterUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- signed, short-lived URL; next/image would cache it
        <img src={posterUrl} alt="" className="absolute inset-0 size-full object-cover opacity-40" />
      ) : null}
      <div role="status" className="relative flex flex-col items-center gap-2 p-6 text-center text-white">
        {children}
      </div>
    </div>
  );
}

/** The circular-arrow icon with the step drawn in, so the label and the picture agree. */
function SkipIcon({ direction }: { direction: "back" | "forward" }) {
  return (
    <span className="relative flex size-5 items-center justify-center">
      <Icon name={direction === "back" ? "rewind-15" : "forward-15"} className="absolute inset-0 size-5" />
      <span className="num relative text-[8px] font-bold leading-none">10</span>
    </span>
  );
}

function MenuHeading({ children }: { children: React.ReactNode }) {
  return (
    <span className="px-2 pb-0.5 pt-1.5 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
      {children}
    </span>
  );
}

function MenuOption({
  active,
  onClick,
  compact,
  children,
}: {
  active: boolean;
  onClick: () => void;
  compact?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={active}
      onClick={onClick}
      className={cn(
        "num rounded-[6px] text-left text-sm font-bold outline-none focus-visible:outline-[3px] focus-visible:outline-ring",
        compact ? "px-1 py-1 text-center" : "px-2 py-1",
        active ? "bg-primary text-primary-foreground" : "hover:bg-accent"
      )}
    >
      {children}
    </button>
  );
}

function CtrlButton({
  label,
  onClick,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      /* 44px targets on touch, tighter with a mouse. */
      className={cn(
        "flex size-11 items-center justify-center rounded-[8px] text-white transition-colors sm:size-9",
        "hover:bg-white/20 focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring",
        pressed && "bg-white/25"
      )}
    >
      {children}
    </button>
  );
}
