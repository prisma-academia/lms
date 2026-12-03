// Shared helpers for the render CLI: paths, script loading/validation,
// narration fitting, clip import, and Remotion's bundled ffmpeg/ffprobe.
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {RenderInternals} from '@remotion/renderer';
import {z} from 'zod';
import {type Lesson, lessonSchema} from '../src/schema';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const OUT_DIR = path.join(ROOT, 'out');
export const SCRIPTS_DIR = path.join(ROOT, 'scripts');
export const ENTRY = path.join(ROOT, 'src', 'index.ts');

export const slugOf = (file: string) => path.basename(file).replace(/\.json$/i, '');

/** Resolve a script argument: absolute, relative to cwd, relative to the studio root, or a bare slug. */
export const resolveScriptPath = (arg: string) => {
	const candidates = [path.resolve(arg), path.resolve(ROOT, arg), path.join(SCRIPTS_DIR, arg), path.join(SCRIPTS_DIR, `${arg}.json`)];
	const found = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
	if (!found) throw new Error(`Script not found: ${arg}`);
	return found;
};

export const loadScript = (file: string): Lesson => {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (e) {
		throw new Error(`${file}: invalid JSON: ${(e as Error).message}`);
	}
	const parsed = lessonSchema.safeParse(raw);
	if (!parsed.success) throw new Error(`${file}: script does not match the schema:\n${z.prettifyError(parsed.error)}`);
	return parsed.data;
};

/** Duration of a PCM/any RIFF WAV file in seconds, from its header. */
export const wavDurationSec = (file: string): number => {
	const buf = fs.readFileSync(file);
	if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file} is not a WAV file`);
	let offset = 12;
	let byteRate = 0;
	while (offset + 8 <= buf.length) {
		const id = buf.toString('ascii', offset, offset + 4);
		const size = buf.readUInt32LE(offset + 4);
		if (id === 'fmt ') byteRate = buf.readUInt32LE(offset + 16);
		if (id === 'data') {
			if (!byteRate) throw new Error(`${file}: data chunk before fmt chunk`);
			const dataSize = Math.min(size, buf.length - offset - 8);
			return dataSize / byteRate;
		}
		offset += 8 + size + (size % 2);
	}
	throw new Error(`${file}: no data chunk`);
};

const isUrl = (s: string) => /^(https?:|data:|blob:)/.test(s);

export type PrepareResult = {lesson: Lesson; notes: string[]};

/**
 * Make a script render-ready:
 *  - narration: public/audio/<slug>/scene-NN.wav (from scripts/tts-windows.ps1) is attached to each scene,
 *    durationSec becomes max(durationSec, audio + 0.5) and captions are paced over the audio.
 *    public/audio/<slug>.wav (single-track mode) becomes the lesson-wide audio if none is set.
 *  - clips: src paths outside public/ are copied to public/clips/_imported/.
 */
export const prepareLesson = (input: Lesson, slug: string, scriptFile: string, opts: {audio: boolean; captions?: boolean}): PrepareResult => {
	const lesson: Lesson = structuredClone(input);
	const notes: string[] = [];
	if (opts.captions !== undefined) lesson.captions = opts.captions;

	if (opts.audio) {
		const dir = path.join(PUBLIC_DIR, 'audio', slug);
		let attached = 0;
		lesson.scenes.forEach((scene, i) => {
			const rel = `audio/${slug}/scene-${String(i + 1).padStart(2, '0')}.wav`;
			const abs = path.join(PUBLIC_DIR, rel);
			if (scene.audio || !fs.existsSync(abs)) return;
			const sec = wavDurationSec(abs);
			scene.audio = rel;
			scene.audioDurationSec = Math.round(sec * 1000) / 1000;
			const fitted = Math.max(scene.durationSec, Math.round((sec + 0.5) * 10) / 10);
			if (fitted > scene.durationSec) notes.push(`scene ${i + 1} (${scene.type}): ${scene.durationSec}s -> ${fitted}s to fit ${sec.toFixed(2)}s narration`);
			scene.durationSec = fitted;
			attached++;
		});
		if (attached) notes.push(`narration: attached ${attached}/${lesson.scenes.length} scene WAVs from ${path.relative(ROOT, dir)}`);
		const single = path.join(PUBLIC_DIR, 'audio', `${slug}.wav`);
		if (!attached && !lesson.audio && fs.existsSync(single)) {
			lesson.audio = `audio/${slug}.wav`;
			notes.push(`narration: using single track public/audio/${slug}.wav (scene durations are not auto-fitted in this mode)`);
		}
	} else {
		lesson.audio = undefined;
		lesson.scenes.forEach((s) => {
			s.audio = undefined;
			s.audioDurationSec = undefined;
		});
	}

	lesson.scenes.forEach((scene, i) => {
		if (scene.type !== 'clip' || isUrl(scene.src)) return;
		const inPublic = path.join(PUBLIC_DIR, scene.src);
		if (fs.existsSync(inPublic)) return;
		const candidates = [path.resolve(path.dirname(scriptFile), scene.src), path.resolve(scene.src), path.resolve(ROOT, scene.src)];
		const found = candidates.find((c) => fs.existsSync(c));
		if (!found) {
			throw new Error(
				`scene ${i + 1} (clip): "${scene.src}" not found in public/ or on disk. Record one with \`npm run record -- <steps.json>\` or point src at an MP4.`,
			);
		}
		const destDir = path.join(PUBLIC_DIR, 'clips', '_imported');
		fs.mkdirSync(destDir, {recursive: true});
		const dest = path.join(destDir, path.basename(found));
		fs.copyFileSync(found, dest);
		scene.src = `clips/_imported/${path.basename(found)}`;
		notes.push(`scene ${i + 1} (clip): imported ${found} -> public/${scene.src}`);
	});
	return {lesson, notes};
};

/** Absolute path of a public/ clip (for duration checks), or null for URLs. */
export const clipPath = (src: string) => (isUrl(src) ? null : path.join(PUBLIC_DIR, src));

// ---------- Remotion's bundled ffmpeg / ffprobe ----------

export const ffBinary = (type: 'ffmpeg' | 'ffprobe') =>
	RenderInternals.getExecutablePath({type, indent: false, logLevel: 'warn', binariesDirectory: null});

const execFileP = promisify(execFile);

export const runFf = async (type: 'ffmpeg' | 'ffprobe', args: string[]) => {
	const bin = ffBinary(type);
	return execFileP(bin, args, {cwd: path.dirname(bin), maxBuffer: 64 * 1024 * 1024, windowsHide: true});
};

export type Probe = {durationSec: number; width?: number; height?: number; fps?: number; videoCodec?: string; audioCodec?: string; sizeBytes: number};

export const probe = async (file: string): Promise<Probe> => {
	const {stdout} = await runFf('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path.resolve(file)]);
	const j = JSON.parse(stdout) as {
		format: {duration?: string};
		streams: {codec_type: string; codec_name: string; width?: number; height?: number; r_frame_rate?: string}[];
	};
	const v = j.streams.find((s) => s.codec_type === 'video');
	const a = j.streams.find((s) => s.codec_type === 'audio');
	const [num, den] = (v?.r_frame_rate ?? '0/1').split('/').map(Number);
	return {
		durationSec: Number(j.format.duration ?? 0),
		width: v?.width,
		height: v?.height,
		fps: den ? Math.round((num / den) * 100) / 100 : undefined,
		videoCodec: v?.codec_name,
		audioCodec: a?.codec_name,
		sizeBytes: fs.statSync(file).size,
	};
};

export const fmtBytes = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} KB`);
export const fmtSec = (s: number) => {
	const t = Math.round(s);
	return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};
