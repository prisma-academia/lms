import { inputError } from "../errors.ts";
import { classifyFfmpegFailure, FFMPEG, ffprobe, inputArgs, positive, run } from "../ffmpeg.ts";
import { roundDuration, type JobResult } from "./video-hls.ts";

/**
 * AUDIO_PROBE: duration plus a waveform for the player (docs/media-pipeline.md).
 * Nothing is uploaded; the source keeps playing progressively.
 *
 * Peaks come from decoding to 8 kHz mono s16le on stdout and keeping the
 * loudest sample per bucket, so memory stays flat however long the file is.
 */

const SAMPLE_RATE = 8000;
const PEAK_COUNT = 800;
/** Fine blocks per final bucket: the real length is only known after decoding. */
const BLOCKS_PER_PEAK = 8;

export type AudioProbeResult = {
  durationSeconds: number;
  /** From decoding; can differ slightly from the container's figure. */
  decodedSeconds: number;
  channels: number | null;
  sampleRate: number | null;
  codec: string | null;
  peaks: number[];
};

type Options = {
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
};

export async function probeAudio(input: string, opts: Options = {}): Promise<AudioProbeResult> {
  const { signal, onProgress } = opts;
  const probe = await ffprobe(input, signal);
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  if (!audio) throw inputError("No audio stream found in the file.");

  const probed = positive(probe.format.duration) ?? positive(audio.duration);
  // Block size from the container's duration estimate (VBR files without a
  // header can be off), then the blocks are folded into PEAK_COUNT buckets.
  const expectedSamples = (probed ?? 600) * SAMPLE_RATE;
  const blockSize = Math.max(1, Math.floor(expectedSamples / (PEAK_COUNT * BLOCKS_PER_PEAK)));

  const blocks: number[] = [];
  let blockMax = 0;
  let inBlock = 0;
  let samples = 0;
  let carry: Buffer | null = null;

  const consume = (chunk: Buffer) => {
    let buf = chunk;
    if (carry) {
      buf = Buffer.concat([carry, chunk]);
      carry = null;
    }
    const usable = buf.length - (buf.length % 2);
    if (usable < buf.length) carry = buf.subarray(usable);
    for (let off = 0; off < usable; off += 2) {
      const v = Math.abs(buf.readInt16LE(off));
      if (v > blockMax) blockMax = v;
      if (++inBlock === blockSize) {
        blocks.push(blockMax);
        blockMax = 0;
        inBlock = 0;
      }
    }
    samples += usable / 2;
    if (probed && onProgress) onProgress(Math.min(1, samples / SAMPLE_RATE / probed));
  };

  try {
    await run(
      FFMPEG,
      [
        "-hide_banner", "-nostdin", "-loglevel", "error",
        ...inputArgs(input),
        "-map", `0:${audio.index}`,
        "-vn", "-sn", "-dn",
        "-ac", "1", "-ar", String(SAMPLE_RATE),
        "-f", "s16le", "-acodec", "pcm_s16le",
        "-",
      ],
      { signal, onStdout: consume }
    );
  } catch (err) {
    signal?.throwIfAborted();
    throw classifyFfmpegFailure(err, "Decoding the audio");
  }
  if (inBlock > 0) blocks.push(blockMax);
  if (samples === 0) throw inputError("The audio could not be decoded (no samples).");

  const decodedSeconds = samples / SAMPLE_RATE;
  const durationSeconds = probed ?? decodedSeconds;
  onProgress?.(1);

  return {
    durationSeconds,
    decodedSeconds,
    channels: audio.channels ?? null,
    sampleRate: positive(audio.sample_rate),
    codec: audio.codec_name ?? null,
    peaks: foldPeaks(blocks, PEAK_COUNT),
  };
}

/**
 * Fold block maxima into at most `count` buckets, normalised so the loudest
 * bucket is 1 (a quiet recording still draws a readable waveform), rounded to
 * 3 decimals. Silence stays all zeros.
 */
export function foldPeaks(blocks: number[], count: number): number[] {
  const n = Math.min(count, blocks.length);
  if (n === 0) return [];
  const out: number[] = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i * blocks.length) / n);
    const to = Math.max(from + 1, Math.floor(((i + 1) * blocks.length) / n));
    let m = 0;
    for (let j = from; j < to; j++) {
      const v = blocks[j] ?? 0;
      if (v > m) m = v;
    }
    out[i] = m;
  }
  const max = Math.max(...out);
  if (max <= 0) return out;
  return out.map((v) => Math.round((v / max) * 1000) / 1000);
}

export function audioJobResult(local: AudioProbeResult): JobResult {
  return {
    durationSeconds: roundDuration(local.durationSeconds),
    width: null,
    height: null,
    posterKey: null,
    hlsMasterKey: null,
    renditions: [],
    derivedBytes: 0,
    peaks: local.peaks,
  };
}
