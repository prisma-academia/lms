/**
 * Subtitle sidecars. The player only ever sees WebVTT: SRT (what most tools
 * and transcription services export) is converted when it is attached.
 *
 * Pure; covered by scripts/verify-subtitles.ts.
 */

export const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;

/**
 * Decode an uploaded file. Subtitle files are often saved in Windows-1252 by
 * older tools; strict UTF-8 first, then that fallback, so "café" never turns
 * into "cafÃ©" on screen.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  return text.replace(/^﻿/, "");
}

const TIMING = /(\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3}/;

export function looksLikeSubtitles(text: string): boolean {
  return TIMING.test(text);
}

/** "1:02:03,4" → "01:02:03.400" (VTT wants dots and 3-digit millis). */
function normalizeTimestamp(ts: string): string {
  const [clock, fracRaw = "0"] = ts.trim().replace(",", ".").split(".");
  const parts = clock.split(":").map((p) => p.padStart(2, "0"));
  if (parts.length === 2) parts.unshift("00");
  const frac = fracRaw.padEnd(3, "0").slice(0, 3);
  return `${parts.join(":")}.${frac}`;
}

export function srtToVtt(srt: string): string {
  const lines = srt.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = ["WEBVTT", ""];
  for (const line of lines) {
    const m = line.match(/^\s*([\d:,.]+)\s*-->\s*([\d:,.]+)(.*)$/);
    if (m) {
      out.push(`${normalizeTimestamp(m[1])} --> ${normalizeTimestamp(m[2])}${m[3] ?? ""}`);
    } else {
      out.push(line);
    }
  }
  // Collapse runs of blank lines a sloppy export leaves behind.
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/**
 * Turn an uploaded subtitle file into VTT. Throws a user-facing message for
 * anything that isn't subtitles.
 */
export function toWebVtt(text: string, filename: string): string {
  const trimmed = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!looksLikeSubtitles(trimmed)) {
    throw new Error("That file has no subtitle timings. Upload a .vtt or .srt file.");
  }
  if (/^WEBVTT/.test(trimmed)) return trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`;
  if (/\.vtt$/i.test(filename)) {
    // Labelled VTT but missing its header: add it rather than reject.
    return `WEBVTT\n\n${trimmed.trimStart()}`;
  }
  return srtToVtt(trimmed);
}

/** BCP 47-ish: "en", "pt-BR", "zh-Hant". Loose on purpose; it is a label key. */
export function isLanguageTag(tag: string): boolean {
  return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag);
}
