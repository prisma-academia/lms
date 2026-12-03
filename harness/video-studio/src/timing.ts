// Scene timing and caption cues. Used by the composition (burned-in captions)
// and by the CLI (WebVTT), so both always agree to the frame.
import type {Lesson, Scene} from './schema';

export const FPS = 30;
export const WIDTH = 1920;
export const HEIGHT = 1080;

export const secToFrames = (sec: number, fps = FPS) => Math.max(1, Math.round(sec * fps));

export type SceneSlot = {scene: Scene; index: number; from: number; frames: number};

export const layoutScenes = (scenes: Scene[], fps = FPS): SceneSlot[] => {
	let from = 0;
	return scenes.map((scene, index) => {
		const frames = secToFrames(scene.durationSec, fps);
		const slot = {scene, index, from, frames};
		from += frames;
		return slot;
	});
};

export const totalFrames = (lesson: Pick<Lesson, 'scenes'>, fps = FPS) =>
	layoutScenes(lesson.scenes, fps).reduce((sum, s) => sum + s.frames, 0);

/** Split a narration line into caption-sized chunks (at most ~2 lines on screen). */
export const splitCaption = (text: string, maxChars = 96): string[] => {
	const clean = text.replace(/\s+/g, ' ').trim();
	if (!clean) return [];
	// Sentences first.
	// Sentence ends: . ! ? then whitespace and a capital/digit/quote, so console.log or example.io stay intact.
	const sentences = clean
		.split(/(?<=[.!?]["')\]]*)\s+(?=[A-Z0-9"'(\[])/)
		.map((s) => s.trim())
		.filter(Boolean);
	// Long sentences: split recursively at the space closest to the middle, preferring
	// one right after clause punctuation (, ; : —), so the parts come out balanced.
	const splitLong = (s: string): string[] => {
		if (s.length <= maxChars) return [s];
		let best = -1;
		let bestScore = Infinity;
		for (let i = 1; i < s.length - 1; i++) {
			if (s[i] !== ' ') continue;
			const score = Math.abs(i - s.length / 2) - (/[,;:—]/.test(s[i - 1]) ? s.length * 0.18 : 0);
			if (score < bestScore) {
				bestScore = score;
				best = i;
			}
		}
		if (best === -1) return [s];
		return [...splitLong(s.slice(0, best).trim()), ...splitLong(s.slice(best + 1).trim())];
	};
	const pieces = sentences.flatMap(splitLong);
	// Merge very short neighbours so captions don't flash.
	const merged: string[] = [];
	for (const p of pieces) {
		const last = merged[merged.length - 1];
		if (last !== undefined && (last.length < 28 || p.length < 20) && last.length + p.length + 1 <= maxChars) {
			merged[merged.length - 1] = `${last} ${p}`;
		} else merged.push(p);
	}
	return merged;
};

export type Cue = {start: number; end: number; text: string; sceneIndex: number};

/**
 * Caption cues in frames. Each scene's caption is chunked and paced by character
 * count over the narration length (audioDurationSec) or, without audio, over the
 * scene. The last chunk stays up until the scene ends.
 */
export const buildCues = (scenes: Scene[], fps = FPS): Cue[] => {
	const cues: Cue[] = [];
	for (const slot of layoutScenes(scenes, fps)) {
		const chunks = splitCaption(slot.scene.caption);
		if (chunks.length === 0) continue;
		const speechFrames = Math.min(
			slot.frames,
			slot.scene.audioDurationSec ? Math.round(slot.scene.audioDurationSec * fps) : Math.round(slot.frames * 0.97),
		);
		const totalChars = chunks.reduce((s, c) => s + c.length, 0);
		let cursor = slot.from;
		chunks.forEach((text, i) => {
			const isLast = i === chunks.length - 1;
			const len = Math.max(1, Math.round((speechFrames * text.length) / totalChars));
			const end = isLast ? slot.from + slot.frames : Math.min(cursor + len, slot.from + slot.frames);
			if (end > cursor) cues.push({start: cursor, end, text, sceneIndex: slot.index});
			cursor = end;
		});
	}
	return cues;
};

const vttTime = (frames: number, fps: number) => {
	const ms = Math.round((frames / fps) * 1000);
	const h = Math.floor(ms / 3600000);
	const m = Math.floor((ms % 3600000) / 60000);
	const s = Math.floor((ms % 60000) / 1000);
	const pad = (n: number, w = 2) => String(n).padStart(w, '0');
	return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
};

export const toWebVtt = (scenes: Scene[], fps = FPS): string => {
	const lines = ['WEBVTT', ''];
	buildCues(scenes, fps).forEach((cue, i) => {
		lines.push(String(i + 1), `${vttTime(cue.start, fps)} --> ${vttTime(cue.end, fps)}`, cue.text, '');
	});
	return lines.join('\n');
};

/** Join a Multiline value. */
export const asText = (v: string | string[] | undefined): string => (Array.isArray(v) ? v.join('\n') : (v ?? ''));
