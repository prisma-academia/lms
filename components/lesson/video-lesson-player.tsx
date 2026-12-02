"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { parseVideoUrl, type VideoEmbed } from "@/lib/media/video-embed";
import { useWatchTracker } from "@/components/media/use-watch-tracker";
import { VideoPlayer } from "@/components/media/video/video-player";
import type { MediaPayload } from "@/components/media/types";

/**
 * Plays a VIDEO_URL lesson and reports what the learner actually watched.
 *
 * All three providers feed the same watch tracker (use-watch-tracker.ts), so
 * completion means "about 90% genuinely played" everywhere, judged by the
 * server — never "the playhead reached the end":
 *
 *  - YouTube through the IFrame Player API: the only way to read currentTime
 *    out of a cross-origin player. Polled once a second while playing.
 *  - Vimeo through its postMessage player protocol (timeupdate/play/pause),
 *    no SDK needed. If the player never says "ready", the lesson falls back
 *    to the dwell clock rather than stranding the learner.
 *  - A direct file link plays in the full VideoPlayer (resume, errors, speed).
 *
 * When a provider can't be observed or can't play (embedding disabled, video
 * private, API blocked) `onUnavailable` fires and the tracker tells the server,
 * which then completes the lesson on dwell time alone.
 */

const IFRAME_API_SRC = "https://www.youtube.com/iframe_api";
const VIMEO_ORIGIN = "https://player.vimeo.com";
/** How long Vimeo gets to say "ready" before we stop waiting for a signal. */
const VIMEO_READY_TIMEOUT_MS = 8000;

type YTPlayer = {
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlaybackRate: () => number;
  getPlayerState: () => number;
  destroy: () => void;
};

type YTNamespace = {
  Player: new (
    el: HTMLElement,
    opts: {
      events?: {
        onReady?: () => void;
        onStateChange?: (e: { data: number }) => void;
        onError?: (e: { data: number }) => void;
      };
    }
  ) => YTPlayer;
  PlayerState: { PLAYING: number; ENDED: number; PAUSED: number; BUFFERING: number };
};

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiPromise: Promise<YTNamespace> | null = null;

/**
 * Load the IFrame API once per page. YouTube's loader calls a single global
 * callback, so a second <script> tag would clobber the first player's ready
 * handler — hence the module-level promise rather than a per-component effect.
 */
function loadYouTubeApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;

  apiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error("YouTube IFrame API loaded without a Player."));
    };
    if (!document.querySelector(`script[src="${IFRAME_API_SRC}"]`)) {
      const script = document.createElement("script");
      script.src = IFRAME_API_SRC;
      script.async = true;
      script.onerror = () => {
        apiPromise = null;
        reject(new Error("Could not load the YouTube player."));
      };
      document.head.appendChild(script);
    }
  });
  return apiPromise;
}

const FRAME_CLASS = "aspect-video w-full rounded-[10px] border-2 border-border bg-black";

/** YouTube error codes → what the learner is told. */
function youtubeErrorMessage(code: number): string {
  if (code === 101 || code === 150) return "The owner of this video doesn't allow it to be played here.";
  if (code === 100) return "This video was removed or made private.";
  if (code === 2) return "This video link is not valid.";
  return "YouTube couldn't play this video.";
}

type ProviderProps = {
  embed: VideoEmbed;
  title: string;
  tracker: ReturnType<typeof useWatchTracker>;
  onUnavailable: () => void;
};

/** Start from the saved position when it is worth resuming. */
function withStart(embed: VideoEmbed, resumeAt: number | null): string {
  if (!resumeAt || resumeAt < 5) return embed.src;
  if (embed.provider === "youtube") {
    const u = new URL(embed.src);
    u.searchParams.set("start", String(Math.floor(resumeAt)));
    return u.toString();
  }
  if (embed.provider === "vimeo") {
    return `${embed.src.split("#")[0]}#t=${Math.floor(resumeAt)}s`;
  }
  return embed.src;
}

function YouTubeEmbed({ embed, title, tracker, onUnavailable, src }: ProviderProps & { src: string }) {
  const hostRef = useRef<HTMLIFrameElement | null>(null);
  const trackerRef = useRef(tracker);
  const unavailableRef = useRef(onUnavailable);
  useEffect(() => {
    trackerRef.current = tracker;
    unavailableRef.current = onUnavailable;
  });

  const [failed, setFailed] = useState<string | null>(null);
  const [apiFailed, setApiFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let player: YTPlayer | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    function stopPolling() {
      if (timer) clearInterval(timer);
      timer = null;
    }

    function sample(playing: boolean) {
      if (!player) return;
      try {
        trackerRef.current.onTime(player.getCurrentTime(), playing, player.getPlaybackRate() || 1, player.getDuration());
      } catch {
        // Player torn down between ticks.
      }
    }

    loadYouTubeApi()
      .then((YT) => {
        const host = hostRef.current;
        if (cancelled || !host) return;
        player = new YT.Player(host, {
          events: {
            onStateChange: (e) => {
              if (e.data === YT.PlayerState.PLAYING) {
                sample(true);
                stopPolling();
                // YouTube emits no per-second event; poll while playing.
                timer = setInterval(() => sample(true), 1000);
                return;
              }
              stopPolling();
              sample(false);
              if (e.data === YT.PlayerState.PAUSED || e.data === YT.PlayerState.ENDED) {
                trackerRef.current.flush();
              }
            },
            onError: (e) => {
              stopPolling();
              setFailed(youtubeErrorMessage(e.data));
              trackerRef.current.markUnavailable();
              unavailableRef.current();
            },
          },
        });
      })
      .catch(() => {
        if (cancelled) return;
        // The bare iframe below still plays; it just can't be observed, so
        // the lesson completes on the dwell clock instead.
        setApiFailed(true);
        trackerRef.current.markUnavailable();
        unavailableRef.current();
      });

    return () => {
      cancelled = true;
      stopPolling();
      sample(false);
      try {
        player?.destroy();
      } catch {
        // The iframe may already be gone with the unmounted subtree.
      }
    };
  }, [src]);

  if (failed) return <ProviderError message={failed} />;

  return (
    <div className={FRAME_CLASS}>
      {/* The API replaces this element with the player iframe. Keyed by src
          so a new lesson gets a fresh element rather than the destroyed one. */}
      <iframe
        key={src}
        ref={hostRef}
        src={src}
        title={title}
        className="h-full w-full rounded-[8px]"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
        allowFullScreen
        data-api-failed={apiFailed || undefined}
        data-provider={embed.provider}
      />
    </div>
  );
}

type VimeoMessage = {
  event?: string;
  method?: string;
  value?: unknown;
  data?: { seconds?: number; duration?: number; playbackRate?: number };
};

function VimeoEmbed({ embed, title, tracker, onUnavailable, src }: ProviderProps & { src: string }) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const trackerRef = useRef(tracker);
  const unavailableRef = useRef(onUnavailable);
  useEffect(() => {
    trackerRef.current = tracker;
    unavailableRef.current = onUnavailable;
  });

  useEffect(() => {
    let ready = false;
    let playing = false;
    let rate = 1;
    let duration = 0;
    let position = 0;

    const post = (msg: Record<string, unknown>) => {
      frameRef.current?.contentWindow?.postMessage(JSON.stringify(msg), VIMEO_ORIGIN);
    };

    const onMessage = (e: MessageEvent) => {
      if (e.origin !== VIMEO_ORIGIN || e.source !== frameRef.current?.contentWindow) return;
      let msg: VimeoMessage;
      try {
        msg = typeof e.data === "string" ? (JSON.parse(e.data) as VimeoMessage) : (e.data as VimeoMessage);
      } catch {
        return;
      }
      switch (msg.event) {
        case "ready":
          if (ready) return;
          ready = true;
          for (const ev of ["play", "pause", "ended", "timeupdate", "seeked", "playbackratechange"]) {
            post({ method: "addEventListener", value: ev });
          }
          post({ method: "getDuration" });
          return;
        case "play":
          playing = true;
          trackerRef.current.onTime(position, true, rate, duration);
          return;
        case "pause":
        case "ended":
          playing = false;
          trackerRef.current.onTime(position, false, rate, duration);
          trackerRef.current.flush();
          return;
        case "seeked":
          trackerRef.current.onSeek();
          return;
        case "playbackratechange":
          rate = Number(msg.data?.playbackRate) || 1;
          return;
        case "timeupdate":
          position = Number(msg.data?.seconds) || 0;
          duration = Number(msg.data?.duration) || duration;
          trackerRef.current.onTime(position, playing, rate, duration);
          return;
      }
      if (msg.method === "getDuration" && typeof msg.value === "number") duration = msg.value;
    };

    window.addEventListener("message", onMessage);
    // The player announces "ready" on its own; nudge it in case we attached
    // after that message went by.
    const nudge = () => post({ method: "ping" });
    const frame = frameRef.current;
    frame?.addEventListener("load", nudge);
    const timeout = setTimeout(() => {
      if (!ready) {
        trackerRef.current.markUnavailable();
        unavailableRef.current();
      }
    }, VIMEO_READY_TIMEOUT_MS);

    return () => {
      clearTimeout(timeout);
      window.removeEventListener("message", onMessage);
      frame?.removeEventListener("load", nudge);
      trackerRef.current.onTime(position, false, rate, duration);
    };
  }, [src]);

  return (
    <iframe
      key={src}
      ref={frameRef}
      src={src}
      title={title}
      className={FRAME_CLASS}
      allow="autoplay; fullscreen; picture-in-picture"
      allowFullScreen
      data-provider={embed.provider}
    />
  );
}

function ProviderError({ message }: { message: string }) {
  return (
    <div role="status" className={`${FRAME_CLASS} flex flex-col items-center justify-center gap-2 p-6 text-center text-white`}>
      <p className="font-heading text-base">This video can&apos;t be played.</p>
      <p className="max-w-md text-sm text-white/80">{message}</p>
      <p className="max-w-md text-xs text-white/60">You can still finish this lesson once its timer runs out.</p>
    </div>
  );
}

const NO_OP = () => {};

/**
 * `onProgress` and `progressUrl` are optional so a server component (the admin
 * course preview) can render this without passing functions across the
 * boundary — a preview has no gate to satisfy and writes no progress.
 */
export function VideoLessonPlayer({
  url,
  title,
  progressUrl = null,
  resumeAt = null,
  onProgress = NO_OP,
  onUnavailable = NO_OP,
}: {
  url: string;
  title: string;
  /** Lesson watch-report endpoint; null = don't track. */
  progressUrl?: string | null;
  /** Saved position to start from. */
  resumeAt?: number | null;
  /** Server-confirmed watched share, 0..1. */
  onProgress?: (fraction: number) => void;
  onUnavailable?: () => void;
}) {
  const embed = useMemo(() => parseVideoUrl(url), [url]);
  const tracker = useWatchTracker({
    // Direct files are tracked by the VideoPlayer they render in.
    progressUrl: embed?.provider === "file" ? null : progressUrl,
    onState: (s) => onProgress(s.completed ? 1 : s.coveredFraction),
  });
  // Decided once per link: a resume prompt that re-seeks on every progress
  // report would fight the learner.
  const [initialResume] = useState(resumeAt);
  const src = useMemo(() => (embed ? withStart(embed, initialResume) : ""), [embed, initialResume]);

  // Direct files get the full player (errors, resume, speed). Its own tracker
  // reports to the same lesson endpoint.
  const filePayload = useMemo<MediaPayload | null>(() => {
    if (!embed || embed.provider !== "file") return null;
    return {
      item: {
        id: `url:${embed.src}`,
        name: title,
        title,
        description: null,
        contentType: "video/mp4",
        mediaKind: "VIDEO",
        sizeBytes: 0,
        durationSeconds: null,
        width: null,
        height: null,
        tags: [],
        folder: null,
        isFree: true,
        priceCents: null,
        currency: null,
        createdAt: new Date(0).toISOString(),
      },
      access: { state: "open", canDownload: false },
      playbackUrl: embed.src,
      posterUrl: null,
      progressUrl,
      progress: initialResume ? { positionSeconds: initialResume, completed: false } : null,
    };
  }, [embed, title, progressUrl, initialResume]);

  if (!embed) {
    // Lessons saved before URL validation existed can still hold anything.
    return (
      <p className="text-sm font-medium text-muted-foreground">
        This video link cannot be played. Ask an administrator to replace it with a YouTube,
        Vimeo, or direct video file link.
      </p>
    );
  }

  if (filePayload) {
    return <VideoPlayer payload={filePayload} onWatchedFraction={onProgress} onUnavailable={onUnavailable} />;
  }

  if (embed.provider === "youtube") {
    return <YouTubeEmbed embed={embed} title={title} tracker={tracker} onUnavailable={onUnavailable} src={src} />;
  }

  return <VimeoEmbed embed={embed} title={title} tracker={tracker} onUnavailable={onUnavailable} src={src} />;
}
