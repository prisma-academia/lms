"use client";

import { useCallback, useEffect, useRef } from "react";
import type { WatchRange } from "@/lib/media/watch-ranges";

/**
 * Records what the learner actually watched and reports it to the server.
 *
 * The player feeds it every `timeupdate`. While media time advances in step
 * with wall-clock time (× playback rate) the current stretch grows; a seek —
 * or any jump the clock cannot explain — closes it and opens a new one. So
 * dragging the scrubber to the end adds nothing, while pausing, rewinding and
 * coming back tomorrow all count. The server merges the stretches into the
 * learner's watched ranges and decides completion (lib/media/watch-ranges.ts);
 * `onState` receives its verdict after every report.
 *
 * Reports go every 15 s while playing, and on pause, end, tab hide, page hide
 * and unmount. They use `fetch(..., { keepalive: true })` — it survives a
 * closing tab like sendBeacon, but can PUT and set the CSRF header (sendBeacon
 * could only POST, which the old endpoint answered with 405, so every unload
 * save was lost).
 */

export type WatchState = {
  positionSeconds: number;
  watchedSeconds: number;
  durationSeconds: number | null;
  coveredFraction: number;
  completed: boolean;
};

const REPORT_INTERVAL_MS = 15_000;
/** Below this, playback "hasn't really started": don't offer a resume. */
const MIN_RESUME_SECONDS = 5;
/** Above this fraction the learner effectively finished — resume from the top. */
const MAX_RESUME_FRACTION = 0.95;

function readCsrfCookie(): string {
  if (typeof document === "undefined") return "";
  const m = document.cookie.match(/(?:^|;\s*)mt-csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export function useWatchTracker(opts: {
  /** PUT endpoint; null = don't track (staff preview, locked item). */
  progressUrl: string | null | undefined;
  onState?: (state: WatchState) => void;
}) {
  const { progressUrl } = opts;
  const onStateRef = useRef(opts.onState);
  useEffect(() => {
    onStateRef.current = opts.onState;
  }, [opts.onState]);

  /** Closed stretches not yet acknowledged by the server. */
  const pending = useRef<WatchRange[]>([]);
  /** The stretch currently growing, if playing. */
  const open = useRef<WatchRange | null>(null);
  const last = useRef<{ media: number; wall: number } | null>(null);
  const position = useRef(0);
  const duration = useRef<number | null>(null);
  const playing = useRef(false);
  const inFlight = useRef(false);
  const lastSentPosition = useRef(-1);

  const closeOpen = useCallback(() => {
    const r = open.current;
    if (r && r[1] - r[0] > 0.2) pending.current.push([r[0], r[1]]);
    open.current = null;
    last.current = null;
  }, []);

  /** Call on every timeupdate (and on play/pause with the current state). */
  const onTime = useCallback(
    (time: number, isPlaying: boolean, rate: number, mediaDuration: number) => {
      position.current = time;
      if (Number.isFinite(mediaDuration) && mediaDuration > 0) duration.current = mediaDuration;
      playing.current = isPlaying;
      if (!isPlaying) {
        closeOpen();
        return;
      }
      const now = performance.now();
      const prev = last.current;
      if (open.current && prev) {
        const mediaDelta = time - prev.media;
        const wallDelta = (now - prev.wall) / 1000;
        // timeupdate fires ~4 Hz; allow generous jitter, but a jump the clock
        // can't explain (a seek the player didn't announce) starts a new stretch.
        const plausible = mediaDelta >= -0.3 && mediaDelta <= wallDelta * Math.max(rate, 1) * 1.5 + 1.5;
        if (plausible) {
          open.current[1] = Math.max(open.current[1], time);
        } else {
          closeOpen();
          open.current = [time, time];
        }
      } else {
        open.current = [time, time];
      }
      last.current = { media: time, wall: now };
    },
    [closeOpen]
  );

  /** Call when the user seeks: the next stretch starts wherever they land. */
  const onSeek = useCallback(() => closeOpen(), [closeOpen]);

  const send = useCallback(
    (extra?: { signalUnavailable?: boolean }) => {
      if (!progressUrl) return;
      const ranges: WatchRange[] = [...pending.current];
      if (open.current && open.current[1] - open.current[0] > 0.2) ranges.push([open.current[0], open.current[1]]);
      const pos = Math.floor(position.current);
      if (ranges.length === 0 && !extra?.signalUnavailable && Math.abs(pos - lastSentPosition.current) < 3) return;
      // One report at a time; the next tick picks up whatever accumulated.
      if (inFlight.current && !extra) return;
      inFlight.current = true;

      const sentPending = pending.current.length;
      const openEnd = open.current?.[1] ?? null;
      const csrf = readCsrfCookie();
      const body = {
        positionSeconds: pos,
        ranges: ranges.map(([s, e]) => [Math.round(s * 100) / 100, Math.round(e * 100) / 100]),
        durationSeconds: duration.current,
        ...(extra?.signalUnavailable ? { signalUnavailable: true } : {}),
        csrfToken: csrf,
      };

      void fetch(progressUrl, {
        method: "PUT",
        keepalive: true,
        credentials: "include",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify(body),
      })
        .then(async (res) => {
          if (!res.ok) return;
          // Acknowledged: drop what was sent. The open stretch continues from
          // where it was reported, so nothing is double-sent or lost.
          pending.current.splice(0, sentPending);
          if (open.current && openEnd != null) open.current[0] = Math.max(open.current[0], openEnd);
          lastSentPosition.current = pos;
          const json = (await res.json().catch(() => null)) as { data?: WatchState } | null;
          if (json?.data) onStateRef.current?.(json.data);
        })
        .catch(() => {
          // Kept in `pending`; the next report retries it.
        })
        .finally(() => {
          inFlight.current = false;
        });
    },
    [progressUrl]
  );

  const flush = useCallback(() => send(), [send]);

  /** The player cannot play/observe this media: completion falls back to dwell. */
  const markUnavailable = useCallback(() => send({ signalUnavailable: true }), [send]);

  // Periodic report while playing.
  useEffect(() => {
    if (!progressUrl) return;
    const t = setInterval(() => {
      if (playing.current) send();
    }, REPORT_INTERVAL_MS);
    return () => clearInterval(t);
  }, [progressUrl, send]);

  // Last chance when the tab hides or the page goes away.
  useEffect(() => {
    if (!progressUrl) return;
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        closeOpen();
        send();
      }
    };
    const onPageHide = () => {
      closeOpen();
      send();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      closeOpen();
      send();
    };
  }, [progressUrl, send, closeOpen]);

  return { onTime, onSeek, flush, markUnavailable };
}

/** Whether a saved position is worth offering as a resume point. */
export function shouldOfferResume(saved: number | null | undefined, duration: number | null): boolean {
  if (!saved || saved < MIN_RESUME_SECONDS) return false;
  if (duration && saved > duration * MAX_RESUME_FRACTION) return false;
  return true;
}
