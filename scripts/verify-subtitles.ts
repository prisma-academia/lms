/**
 * Subtitle conversion (lib/media/subtitles.ts). The player only reads WebVTT;
 * a bad conversion is captions that silently never appear.
 *
 *   npm run verify:subtitles
 */
import { decodeSubtitleBytes, isLanguageTag, srtToVtt, toWebVtt } from "../lib/media/subtitles";

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      got  ${a}\n      want ${e}`}`);
}

const srt = "﻿1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n\r\n2\r\n0:01:02,5 --> 0:01:04,25\r\nWorld <i>again</i>\r\n";
check(
  "SRT becomes VTT: header, dotted millis, padded hours, cue ids kept",
  srtToVtt(srt),
  "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nHello\n\n2\n00:01:02.500 --> 00:01:04.250\nWorld <i>again</i>\n"
);
check("VTT passes through unchanged", toWebVtt("WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n", "a.vtt"), "WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n");
check("a .vtt missing its header gets one", toWebVtt("00:00:01.000 --> 00:00:02.000\nHi", "a.vtt").startsWith("WEBVTT\n\n00:00:01.000"), true);
check(
  "a file with no timings is refused with a readable message",
  (() => {
    try {
      toWebVtt("just some text", "notes.srt");
      return "accepted";
    } catch (e) {
      return (e as Error).message;
    }
  })(),
  "That file has no subtitle timings. Upload a .vtt or .srt file."
);
check(
  "Windows-1252 files decode without mojibake",
  decodeSubtitleBytes(new Uint8Array([0x63, 0x61, 0x66, 0xe9])),
  "café"
);
check("UTF-8 with BOM decodes and loses the BOM", decodeSubtitleBytes(new TextEncoder().encode("﻿hé")), "hé");
check("language tags", ["en", "pt-BR", "zh-Hant", "english", "e", "en_US"].map(isLanguageTag), [true, true, true, false, false, false]);

if (failed) {
  console.error(`\n${failed} subtitle check(s) failed.`);
  process.exit(1);
}
console.log("\nAll subtitle checks passed.");
