"use client";

import { useEffect, useRef, useState } from "react";
import type HlsType from "hls.js";

/**
 * Attaches the best available source to a <video> element.
 *
 *  1. HLS through hls.js (Media Source Extensions) — Chrome, Edge, Firefox,
 *     and iOS 17.1+ via ManagedMediaSource. Adaptive: hls.js picks the
 *     rendition from measured bandwidth and the player's size.
 *  2. Native HLS — Safari where MSE is unavailable. Safari adapts itself; no
 *     manual quality menu there.
 *  3. The original file, progressively — while the ladder is still being
 *     produced, or for items that were never processed.
 *
 * hls.js is imported lazily: pages that never play a stream don't pay for it.
 * The source is managed imperatively, so the <video> must not get a `src` prop.
 *
 * Fatal errors are not retried blindly here: an expired playback token or
 * signed URL looks exactly like a dead network, and the cure is a FRESH
 * payload. `onFatal` hands that decision to the player, which refreshes once
 * and re-attaches at the same position.
 */

export type QualityLevel = { index: number; height: number; label: string };
export type SourceMode = "hls" | "native-hls" | "progressive" | "none";
export type FatalKind = "network" | "media" | "format";

const BW_KEY = "mt-player-bw";
const QUALITY_KEY = "mt-player-quality";

function savedQuality(): number | "auto" {
  try {
    const v = localStorage.getItem(QUALITY_KEY);
    if (!v || v === "auto") return "auto";
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : "auto";
  } catch {
    return "auto";
  }
}

export function useMediaSource(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  opts: {
    hlsUrl: string | null;
    progressiveUrl: string | null;
    /** Seconds to start at once the source is ready (resume / recovery). */
    startAt?: number | null;
    onFatal: (kind: FatalKind, detail: string) => void;
  }
) {
  const { hlsUrl, progressiveUrl } = opts;
  const [mode, setMode] = useState<SourceMode>("none");
  const [levels, setLevels] = useState<QualityLevel[]>([]);
  /** -1 = automatic. */
  const [selected, setSelected] = useState<number>(-1);
  /** The level actually playing (meaningful under Auto). */
  const [playingLevel, setPlayingLevel] = useState<number>(-1);
  const hlsRef = useRef<HlsType | null>(null);

  // Read through refs so a re-render with new callbacks doesn't tear down
  // and rebuild the whole pipeline mid-playback.
  const onFatalRef = useRef(opts.onFatal);
  const startAtRef = useRef(opts.startAt ?? null);
  useEffect(() => {
    onFatalRef.current = opts.onFatal;
    startAtRef.current = opts.startAt ?? null;
  });

  useEffect(() => {
    const maybeVideo = videoRef.current;
    if (!maybeVideo) return;
    // Typed non-null for the hoisted helpers below, which don't see the narrowing.
    const video: HTMLVideoElement = maybeVideo;
    let cancelled = false;
    let hls: HlsType | null = null;
    let mediaRecoveries = 0;

    const applyStart = () => {
      const t = startAtRef.current;
      if (t != null && t > 0 && Number.isFinite(t)) {
        try {
          video.currentTime = t;
        } catch {
          // Not seekable yet; the next loadedmetadata will not re-apply, which
          // only costs the learner a manual seek.
        }
      }
    };

    const attachProgressive = (url: string) => {
      setMode("progressive");
      video.addEventListener("loadedmetadata", applyStart, { once: true });
      video.src = url;
    };

    const onNativeError = () => {
      const err = video.error;
      if (!err) return;
      // MEDIA_ERR_SRC_NOT_SUPPORTED (4) = format/codec, or a 403 on the URL —
      // indistinguishable from here, so it is reported as "format" and the
      // player's refresh disambiguates.
      const kind: FatalKind = err.code === 4 ? "format" : err.code === 2 ? "network" : "media";
      onFatalRef.current(kind, err.message || `Media error ${err.code}`);
    };
    video.addEventListener("error", onNativeError);

    async function attach() {
      if (hlsUrl) {
        const { default: Hls } = await import("hls.js");
        if (cancelled) return;

        if (Hls.isSupported()) {
          let estimate: number | undefined;
          try {
            const saved = Number(localStorage.getItem(BW_KEY));
            if (Number.isFinite(saved) && saved > 0) estimate = saved;
          } catch {}

          hls = new Hls({
            capLevelToPlayerSize: true,
            startLevel: -1,
            ...(estimate ? { abrEwmaDefaultEstimate: estimate } : {}),
            maxBufferLength: 30,
            backBufferLength: 60,
            startPosition: startAtRef.current && startAtRef.current > 0 ? startAtRef.current : -1,
          });
          hlsRef.current = hls;
          setMode("hls");

          hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
            const list = data.levels
              .map((l, index) => ({ index, height: l.height, label: `${l.height}p` }))
              .sort((a, b) => b.height - a.height);
            setLevels(list);
            const pref = savedQuality();
            if (pref !== "auto" && hls) {
              const match = list.find((l) => l.height === pref);
              if (match) {
                hls.currentLevel = match.index;
                setSelected(match.index);
              }
            }
          });
          hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => setPlayingLevel(data.level));
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (!data.fatal || !hls) return;
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
              // Decoder hiccups are usually recoverable in place.
              mediaRecoveries++;
              if (mediaRecoveries === 2) hls.swapAudioCodec();
              hls.recoverMediaError();
              return;
            }
            const kind: FatalKind = data.type === Hls.ErrorTypes.NETWORK_ERROR ? "network" : "media";
            onFatalRef.current(kind, data.details || String(data.type));
          });

          hls.loadSource(hlsUrl);
          hls.attachMedia(video);
          return;
        }

        if (video.canPlayType("application/vnd.apple.mpegurl")) {
          setMode("native-hls");
          video.addEventListener("loadedmetadata", applyStart, { once: true });
          video.src = hlsUrl;
          return;
        }
      }

      if (progressiveUrl) {
        attachProgressive(progressiveUrl);
        return;
      }
      setMode("none");
    }

    void attach().catch((err: unknown) => {
      // hls.js failed to load (offline, blocked chunk): fall back to the file.
      if (cancelled) return;
      if (progressiveUrl) attachProgressive(progressiveUrl);
      else onFatalRef.current("network", err instanceof Error ? err.message : "Could not load the player.");
    });

    return () => {
      cancelled = true;
      video.removeEventListener("error", onNativeError);
      video.removeEventListener("loadedmetadata", applyStart);
      if (hls) {
        try {
          const bw = hls.bandwidthEstimate;
          if (Number.isFinite(bw) && bw > 0) localStorage.setItem(BW_KEY, String(Math.round(bw)));
        } catch {}
        hls.destroy();
      }
      hlsRef.current = null;
      setLevels([]);
      setSelected(-1);
      setPlayingLevel(-1);
      // Detach so the element stops fetching; a bare removeAttribute keeps
      // the old resource alive until load() resets the element.
      video.removeAttribute("src");
      video.load();
    };
  }, [videoRef, hlsUrl, progressiveUrl]);

  /** -1 = Auto. Remembered across videos. */
  function selectLevel(index: number) {
    const hls = hlsRef.current;
    if (!hls) return;
    // currentLevel switches immediately (flushes the buffer); nextLevel would
    // wait out the buffer, which feels broken when the user asked for 360p
    // because playback is stalling.
    hls.currentLevel = index;
    setSelected(index);
    try {
      const height = levels.find((l) => l.index === index)?.height;
      localStorage.setItem(QUALITY_KEY, index === -1 || !height ? "auto" : String(height));
    } catch {}
  }

  const playingHeight = levels.find((l) => l.index === playingLevel)?.height ?? null;

  return { mode, levels, selected, playingHeight, selectLevel };
}
