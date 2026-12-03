// The lesson "script" format. One JSON file in scripts/ = one lesson video.
// Shared by the Remotion bundle (composition props) and the Node CLI (validation),
// so keep it free of Node or browser APIs. No .default()/.transform(): the
// composition props and the JSON on disk have exactly the same shape.
import {z} from 'zod';

/** Text that may be written as one string with \n or as an array of lines (easier in JSON). */
export const multiline = z.union([z.string(), z.array(z.string())]);
export type Multiline = z.infer<typeof multiline>;

export const themeSchema = z
	.object({
		background: z.string(),
		backgroundAlt: z.string(),
		surface: z.string(),
		surfaceBorder: z.string(),
		text: z.string(),
		muted: z.string(),
		accent: z.string(),
		accent2: z.string(),
		accent3: z.string(),
		success: z.string(),
		warning: z.string(),
		danger: z.string(),
		codeBg: z.string(),
		fontFamily: z.string(),
		monoFamily: z.string(),
	})
	.partial();
export type ThemeOverride = z.infer<typeof themeSchema>;

/** A theme colour key (accent, accent2, accent3, success, warning, danger, muted) or any CSS colour. */
const tone = z.string();

const base = {
	/** Seconds this scene stays on screen. Auto-extended to fit narration when a scene WAV exists. */
	durationSec: z.number().positive().max(900),
	/** Narration line. Burned in as captions and written to the .vtt; also what TTS speaks. */
	caption: z.string(),
	/** Optional per-scene audio file (path under public/ or http URL). Set by the render CLI when narration exists. */
	audio: z.string().optional(),
	/** Length of the narration audio in seconds (set by the CLI); captions are paced over it. */
	audioDurationSec: z.number().positive().optional(),
};

export const diagramNodeSchema = z.object({
	id: z.string(),
	label: z.string(),
	sub: z.string().optional(),
	/** Centre position in % of the diagram area (0-100). Omit both to auto-layout in a row. */
	x: z.number().min(0).max(100).optional(),
	y: z.number().min(0).max(100).optional(),
	/** Box width in px (auto from label length when omitted). */
	w: z.number().positive().optional(),
	tone: tone.optional(),
});

export const diagramEdgeSchema = z.object({
	from: z.string(),
	to: z.string(),
	label: z.string().optional(),
	/** Arrowheads on both ends. */
	bidirectional: z.boolean().optional(),
	dashed: z.boolean().optional(),
	/** Bend the edge: -1..1 (fraction of its length). Use opposite signs for a request/response pair. */
	curve: z.number().min(-1).max(1).optional(),
	/** Animate a "message" dot travelling along the edge once drawn. */
	flow: z.boolean().optional(),
	tone: tone.optional(),
});

export const diagramSpecSchema = z.object({
	nodes: z.array(diagramNodeSchema).min(1),
	edges: z.array(diagramEdgeSchema),
});
export type DiagramSpec = z.infer<typeof diagramSpecSchema>;

export const titleScene = z.object({
	type: z.literal('title'),
	...base,
	kicker: z.string().optional(),
	title: z.string(),
	subtitle: z.string().optional(),
	/** Small chips under the subtitle, e.g. ["Module 2", "12 min"]. */
	meta: z.array(z.string()).optional(),
});

export const bulletsScene = z.object({
	type: z.literal('bullets'),
	...base,
	kicker: z.string().optional(),
	heading: z.string(),
	points: z.array(z.union([z.string(), z.object({text: z.string(), sub: z.string().optional()})])).min(1).max(8),
	/** Show numbers instead of dots. */
	numbered: z.boolean().optional(),
});

export const diagramScene = z.object({
	type: z.literal('diagram'),
	...base,
	kicker: z.string().optional(),
	heading: z.string().optional(),
	...diagramSpecSchema.shape,
});

export const codeScene = z.object({
	type: z.literal('code'),
	...base,
	kicker: z.string().optional(),
	heading: z.string().optional(),
	filename: z.string().optional(),
	language: z.enum(['ts', 'tsx', 'js', 'json', 'python', 'bash', 'text']).optional(),
	code: multiline,
	/** lines = reveal line by line (default), type = typewriter, all = show at once. */
	reveal: z.enum(['lines', 'type', 'all']).optional(),
	/** Stepped through in order after the reveal. Lines are 1-based and inclusive. */
	highlights: z
		.array(
			z.object({
				from: z.number().int().positive(),
				to: z.number().int().positive().optional(),
				note: z.string().optional(),
				/** Start time (seconds into the scene). Default: evenly spaced after the reveal. */
				atSec: z.number().nonnegative().optional(),
			}),
		)
		.optional(),
});

export const terminalScene = z.object({
	type: z.literal('terminal'),
	...base,
	kicker: z.string().optional(),
	heading: z.string().optional(),
	title: z.string().optional(),
	prompt: z.string().optional(),
	steps: z
		.array(
			z.object({
				cmd: z.string(),
				output: multiline.optional(),
				/** Extra pause after this step's output, seconds. */
				pauseSec: z.number().nonnegative().optional(),
			}),
		)
		.min(1),
	/** Typing speed in characters per second (default 26; slowed/sped up to fit the scene). */
	typingCps: z.number().positive().optional(),
});

export const quoteScene = z.object({
	type: z.literal('quote'),
	...base,
	text: z.string(),
	attribution: z.string().optional(),
});

export const calloutScene = z.object({
	type: z.literal('callout'),
	...base,
	variant: z.enum(['info', 'tip', 'warning', 'note']).optional(),
	title: z.string(),
	text: z.string().optional(),
	points: z.array(z.string()).max(5).optional(),
});

export const splitScene = z.object({
	type: z.literal('split'),
	...base,
	kicker: z.string().optional(),
	heading: z.string(),
	text: z.string().optional(),
	points: z.array(z.string()).max(6).optional(),
	diagram: diagramSpecSchema,
	diagramSide: z.enum(['left', 'right']).optional(),
});

export const recapScene = z.object({
	type: z.literal('recap'),
	...base,
	heading: z.string().optional(),
	items: z.array(z.string()).min(1).max(10),
});

export const clipScene = z.object({
	type: z.literal('clip'),
	...base,
	/** MP4/WebM: path under public/, a path on disk (the CLI copies it into public/clips/_imported), or http(s) URL. */
	src: z.string(),
	/** Skip this many seconds at the start of the file. */
	startSec: z.number().nonnegative().optional(),
	playbackRate: z.number().positive().max(4).optional(),
	/** 0 (default) = muted, 1 = original loudness. */
	volume: z.number().min(0).max(1).optional(),
	/** Show inside a window frame with a title bar (default) or full-bleed. */
	framed: z.boolean().optional(),
	/** Title-bar text when framed (e.g. a URL). */
	windowTitle: z.string().optional(),
	fit: z.enum(['contain', 'cover']).optional(),
	lowerThird: z.object({title: z.string(), subtitle: z.string().optional()}).optional(),
});

export const outroScene = z.object({
	type: z.literal('outro'),
	...base,
	kicker: z.string().optional(),
	title: z.string(),
	subtitle: z.string().optional(),
	/** "Up next" lesson title. */
	next: z.string().optional(),
});

export const sceneSchema = z.discriminatedUnion('type', [
	titleScene,
	bulletsScene,
	diagramScene,
	codeScene,
	terminalScene,
	quoteScene,
	calloutScene,
	splitScene,
	recapScene,
	clipScene,
	outroScene,
]);
export type Scene = z.infer<typeof sceneSchema>;
export type SceneOf<T extends Scene['type']> = Extract<Scene, {type: T}>;

export const lessonSchema = z.object({
	title: z.string(),
	subtitle: z.string().optional(),
	/** Course name, shown in the header chip on content scenes. */
	course: z.string().optional(),
	theme: themeSchema.optional(),
	/** Burn captions into the video (default true). The .vtt is written either way. */
	captions: z.boolean().optional(),
	/** One narration track for the whole lesson (path under public/ or URL). Per-scene audio is preferred. */
	audio: z.string().optional(),
	/** Which second of the video becomes out/<slug>-poster.png (default: 2.0, on the title card). */
	posterSec: z.number().nonnegative().optional(),
	scenes: z.array(sceneSchema).min(1),
});
export type Lesson = z.infer<typeof lessonSchema>;

export const thumbnailSchema = z.object({
	title: z.string(),
	subtitle: z.string().optional(),
	tag: z.string().optional(),
	theme: themeSchema.optional(),
});
export type ThumbnailProps = z.infer<typeof thumbnailSchema>;
