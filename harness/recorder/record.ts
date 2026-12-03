// Screen recorder for real footage (used by `clip` scenes or uploaded as-is).
//
//   cd harness/video-studio
//   npm run record -- ../recorder/steps/mcp-homepage.json
//   npm run record -- --url https://example.com --out public/clips/example.mp4 [--seconds 12]
//
// Launches the locally installed Chrome (or Edge with --browser msedge) through playwright-core,
// runs the steps with Playwright's recordVideo at 1920x1080, then converts the WebM to H.264 MP4
// with the ffmpeg that ships with Remotion. Options: --browser chrome|msedge, --headed, --keep-webm.
//
// Steps file (paths are relative to the steps file):
// {
//   "output": "../../video-studio/public/clips/name.mp4",
//   "browser": "chrome", "colorScheme": "dark", "viewport": {"width": 1920, "height": 1080},
//   "steps": [
//     {"action": "goto", "url": "https://..."},
//     {"action": "wait", "ms": 1500}            | {"action": "wait", "selector": "h1"},
//     {"action": "click", "selector": "text=Docs"},
//     {"action": "type", "selector": "input", "text": "hello", "delayMs": 70},
//     {"action": "press", "key": "Enter"},
//     {"action": "hover", "selector": "nav a"},
//     {"action": "scroll", "by": 800, "durationMs": 1600} | {"action": "scroll", "to": "bottom" | "top" | "<selector>"}
//   ]
// }
// Recording starts trimmed at the end of the first goto, so the blank tab is cut.
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs, promisify} from 'node:util';
import type {Page} from '../video-studio/node_modules/playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDIO = path.resolve(HERE, '..', 'video-studio');
// playwright-core and @remotion/renderer are dependencies of the video-studio package.
const studioRequire = createRequire(path.join(STUDIO, 'package.json'));
const {chromium} = studioRequire('playwright-core') as typeof import('../video-studio/node_modules/playwright-core');
const {RenderInternals} = studioRequire('@remotion/renderer') as typeof import('../video-studio/node_modules/@remotion/renderer');

type Step =
	| {action: 'goto'; url: string}
	| {action: 'wait'; ms?: number; selector?: string}
	| {action: 'click'; selector: string}
	| {action: 'type'; selector: string; text: string; delayMs?: number}
	| {action: 'press'; key: string}
	| {action: 'hover'; selector: string}
	| {action: 'scroll'; by?: number; to?: string; durationMs?: number};

type StepsFile = {
	output?: string;
	browser?: 'chrome' | 'msedge';
	colorScheme?: 'dark' | 'light';
	viewport?: {width: number; height: number};
	steps: Step[];
};

const ACTIONS = new Set(['goto', 'wait', 'click', 'type', 'press', 'hover', 'scroll']);

const validate = (spec: StepsFile, file: string) => {
	if (!Array.isArray(spec.steps) || spec.steps.length === 0) throw new Error(`${file}: "steps" must be a non-empty array`);
	spec.steps.forEach((s, i) => {
		if (!ACTIONS.has(s.action)) throw new Error(`${file}: step ${i + 1} has unknown action "${(s as {action: string}).action}"`);
		if (s.action === 'goto' && !s.url) throw new Error(`${file}: step ${i + 1} (goto) needs "url"`);
		if ((s.action === 'click' || s.action === 'type' || s.action === 'hover') && !s.selector) throw new Error(`${file}: step ${i + 1} (${s.action}) needs "selector"`);
	});
};

/** Eased scroll inside the page so the recording looks like a smooth human scroll. */
// Passed as a string: tsx/esbuild wrap named inner functions in a __name() helper that
// does not exist inside the page, so serialised arrow functions with inner consts break.
const SMOOTH_SCROLL_JS = `(([target, durationMs]) => new Promise((resolve) => {
	const start = window.scrollY;
	const max = document.documentElement.scrollHeight - window.innerHeight;
	const end = Math.max(0, Math.min(max, target));
	const t0 = performance.now();
	function ease(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
	function tick(now) {
		const p = Math.min(1, (now - t0) / durationMs);
		window.scrollTo(0, start + (end - start) * ease(p));
		if (p < 1) requestAnimationFrame(tick); else resolve();
	}
	requestAnimationFrame(tick);
}))`;

const smoothScroll = async (page: Page, target: number, durationMs: number) => {
	await page.evaluate(`${SMOOTH_SCROLL_JS}([${Number(target)}, ${Number(durationMs)}])`);
};

const runStep = async (page: Page, step: Step) => {
	switch (step.action) {
		case 'goto':
			await page.goto(step.url, {waitUntil: 'load', timeout: 60_000});
			await page.waitForLoadState('networkidle', {timeout: 10_000}).catch(() => undefined);
			return;
		case 'wait':
			if (step.selector) await page.waitForSelector(step.selector, {timeout: 30_000});
			if (step.ms) await page.waitForTimeout(step.ms);
			return;
		case 'click':
			await page.click(step.selector, {timeout: 30_000});
			return;
		case 'type':
			await page.click(step.selector, {timeout: 30_000});
			await page.keyboard.type(step.text, {delay: step.delayMs ?? 70});
			return;
		case 'press':
			await page.keyboard.press(step.key);
			return;
		case 'hover':
			await page.hover(step.selector, {timeout: 30_000});
			return;
		case 'scroll': {
			const duration = step.durationMs ?? 1500;
			let target: number;
			if (step.to === 'bottom') target = await page.evaluate(() => document.documentElement.scrollHeight);
			else if (step.to === 'top') target = 0;
			else if (step.to) target = await page.$eval(step.to, (el) => el.getBoundingClientRect().top + window.scrollY - 120);
			else target = (await page.evaluate(() => window.scrollY)) + (step.by ?? 600);
			await smoothScroll(page, target, duration);
			await page.waitForTimeout(150);
			return;
		}
	}
};

async function main() {
	const {values, positionals} = parseArgs({
		allowPositionals: true,
		options: {
			url: {type: 'string'},
			out: {type: 'string'},
			seconds: {type: 'string'},
			browser: {type: 'string'},
			headed: {type: 'boolean', default: false},
			'keep-webm': {type: 'boolean', default: false},
		},
	});

	let spec: StepsFile;
	let baseDir = process.cwd();
	if (positionals[0]) {
		const file = path.resolve(positionals[0]);
		spec = JSON.parse(fs.readFileSync(file, 'utf8')) as StepsFile;
		baseDir = path.dirname(file);
		validate(spec, file);
	} else if (values.url) {
		// Quick mode: load the page, then scroll down through it in steps.
		const seconds = Number(values.seconds ?? 12);
		const scrolls = Math.max(1, Math.round((seconds - 2) / 2));
		spec = {steps: [{action: 'goto', url: values.url}, {action: 'wait', ms: 1500}, ...Array.from({length: scrolls}, () => ({action: 'scroll' as const, by: 700, durationMs: 1600})), {action: 'wait', ms: 600}]};
	} else {
		console.error('Usage: npm run record -- <steps.json> | --url <url> [--out file.mp4] [--seconds 12] [--browser chrome|msedge] [--headed]');
		process.exit(1);
	}

	const outArg = values.out ?? spec.output;
	const output = outArg
		? path.resolve(values.out ? process.cwd() : baseDir, outArg)
		: path.join(STUDIO, 'out', 'recordings', `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`);
	fs.mkdirSync(path.dirname(output), {recursive: true});
	const viewport = spec.viewport ?? {width: 1920, height: 1080};
	const channel = values.browser ?? spec.browser ?? 'chrome';
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-recorder-'));

	console.log(`Launching ${channel} (${values.headed ? 'headed' : 'headless'}) at ${viewport.width}x${viewport.height}...`);
	const browser = await chromium.launch({channel, headless: !values.headed});
	const context = await browser.newContext({
		viewport,
		deviceScaleFactor: 1,
		colorScheme: spec.colorScheme ?? 'dark',
		recordVideo: {dir: tmpDir, size: viewport},
	});
	const page = await context.newPage();
	const recStart = Date.now();
	let trimStart = 0;
	let firstGoto = true;
	try {
		for (const [i, step] of spec.steps.entries()) {
			console.log(`  ${i + 1}/${spec.steps.length} ${step.action} ${'url' in step ? step.url : 'selector' in step ? step.selector : ''}`);
			await runStep(page, step);
			if (step.action === 'goto' && firstGoto) {
				firstGoto = false;
				trimStart = (Date.now() - recStart) / 1000;
			}
		}
	} finally {
		await context.close(); // finalises the WebM
		await browser.close();
	}
	const video = page.video();
	const webm = video ? await video.path() : null;
	if (!webm || !fs.existsSync(webm)) throw new Error('Playwright did not produce a video file');
	const totalSec = (Date.now() - recStart) / 1000;

	console.log(`Converting WebM -> MP4 (trim ${trimStart.toFixed(2)}s of page load)...`);
	const ffmpeg = RenderInternals.getExecutablePath({type: 'ffmpeg', indent: false, logLevel: 'warn', binariesDirectory: null});
	await promisify(execFile)(
		ffmpeg,
		['-y', '-ss', trimStart.toFixed(2), '-i', webm, '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', '30', '-movflags', '+faststart', '-an', output],
		{cwd: path.dirname(ffmpeg), maxBuffer: 64 * 1024 * 1024, windowsHide: true},
	);
	if (values['keep-webm']) fs.copyFileSync(webm, output.replace(/\.mp4$/i, '.webm'));
	fs.rmSync(tmpDir, {recursive: true, force: true});
	console.log(`Saved ${output} (${(fs.statSync(output).size / 1024 / 1024).toFixed(1)} MB, ~${(totalSec - trimStart).toFixed(1)}s)`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
