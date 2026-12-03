// npm run render -- scripts/<slug>.json [more.json ...] [flags]
// npm run render:all [flags]
//
// For each script writes out/<slug>.mp4 (H.264 + AAC), out/<slug>.vtt and out/<slug>-poster.png,
// plus out/<slug>.props.json (the exact props rendered, after narration fitting).
//
// Flags:
//   --all               render every scripts/*.json
//   --no-captions       do not burn captions into the video (the .vtt is still written)
//   --no-audio          ignore narration WAVs in public/audio/<slug>/
//   --skip-video        only write .vtt, poster and props (fast check)
//   --stills            also write one check still per scene to out/checks/<slug>/
//   --concurrency=N     parallel browser tabs (default: Remotion's default)
//   --crf=N             H.264 quality, lower = better/larger (default 20)
//   --no-cache          bundle without the webpack cache (node_modules/.cache, ~250-500 MB on disk)
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {bundle} from '@remotion/bundler';
import {renderMedia, renderStill, selectComposition} from '@remotion/renderer';
import {layoutScenes, toWebVtt, totalFrames, FPS} from '../src/timing';
import {ENTRY, OUT_DIR, ROOT, SCRIPTS_DIR, clipPath, fmtBytes, fmtSec, loadScript, prepareLesson, probe, resolveScriptPath, slugOf} from './lib';

async function main() {
	const {values, positionals} = parseArgs({
		allowPositionals: true,
		options: {
			all: {type: 'boolean', default: false},
			'no-captions': {type: 'boolean', default: false},
			'no-audio': {type: 'boolean', default: false},
			'no-cache': {type: 'boolean', default: false},
			'skip-video': {type: 'boolean', default: false},
			stills: {type: 'boolean', default: false},
			concurrency: {type: 'string'},
			crf: {type: 'string', default: '20'},
		},
	});

	const files = values.all
		? fs.readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(SCRIPTS_DIR, f))
		: positionals.map(resolveScriptPath);
	if (files.length === 0) {
		console.error('Usage: npm run render -- scripts/<slug>.json [--no-captions] [--no-audio] [--skip-video] [--stills]\n       npm run render:all');
		process.exit(1);
	}

	// Validate + prepare everything before the (slow) bundle so mistakes fail fast.
	const jobs = files.map((file) => {
		const slug = slugOf(file);
		const {lesson, notes} = prepareLesson(loadScript(file), slug, file, {
			audio: !values['no-audio'],
			captions: values['no-captions'] ? false : undefined,
		});
		return {file, slug, lesson, notes};
	});

	// Clip scenes longer than their source would freeze/blank: warn early.
	for (const job of jobs) {
		for (const [i, s] of job.lesson.scenes.entries()) {
			if (s.type !== 'clip') continue;
			const p = clipPath(s.src);
			if (!p) continue;
			const meta = await probe(p);
			const usable = (meta.durationSec - (s.startSec ?? 0)) / (s.playbackRate ?? 1);
			if (usable + 0.05 < s.durationSec) {
				console.warn(`! ${job.slug} scene ${i + 1}: clip ${s.src} has ${usable.toFixed(1)}s of footage but the scene lasts ${s.durationSec}s`);
			}
		}
	}

	fs.mkdirSync(OUT_DIR, {recursive: true});
	const t0 = Date.now();
	console.log('Bundling...');
	const serveUrl = await bundle({entryPoint: ENTRY, rootDir: ROOT, publicDir: path.join(ROOT, 'public'), enableCaching: !values['no-cache']});
	process.on('exit', () => fs.rmSync(serveUrl, {recursive: true, force: true}));
	console.log(`Bundled in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

	const summary: string[] = [];
	for (const job of jobs) {
		const {slug, lesson} = job;
		console.log(`\n== ${slug}: "${lesson.title}" (${lesson.scenes.length} scenes, ${fmtSec(totalFrames(lesson) / FPS)})`);
		job.notes.forEach((n) => console.log(`   ${n}`));
		const inputProps = lesson as unknown as Record<string, unknown>;
		const composition = await selectComposition({serveUrl, id: 'Lesson', inputProps});

		const vttPath = path.join(OUT_DIR, `${slug}.vtt`);
		fs.writeFileSync(vttPath, toWebVtt(lesson.scenes, FPS));
		fs.writeFileSync(path.join(OUT_DIR, `${slug}.props.json`), JSON.stringify(lesson, null, 2));

		const posterFrame = Math.min(composition.durationInFrames - 1, Math.round((lesson.posterSec ?? 2) * FPS));
		const posterPath = path.join(OUT_DIR, `${slug}-poster.png`);
		const posterProps = {...lesson, captions: false} as unknown as Record<string, unknown>;
		// In Remotion v4 the component receives composition.props, so override them there (inputProps alone is not enough).
		await renderStill({composition: {...composition, props: posterProps}, serveUrl, output: posterPath, frame: posterFrame, inputProps: posterProps, imageFormat: 'png'});
		console.log(`   poster  -> ${path.relative(ROOT, posterPath)} (frame ${posterFrame})`);

		if (values.stills) {
			const dir = path.join(OUT_DIR, 'checks', slug);
			fs.mkdirSync(dir, {recursive: true});
			for (const slot of layoutScenes(lesson.scenes)) {
				// 70% into each scene: after reveals, while highlights/captions are visible.
				const frame = slot.from + Math.floor(slot.frames * 0.7);
				const out = path.join(dir, `scene-${String(slot.index + 1).padStart(2, '0')}-${slot.scene.type}.png`);
				await renderStill({composition, serveUrl, output: out, frame, inputProps, imageFormat: 'png'});
			}
			console.log(`   stills  -> ${path.relative(ROOT, dir)}/`);
		}

		if (values['skip-video']) {
			summary.push(`${slug}: video skipped`);
			continue;
		}
		const mp4Path = path.join(OUT_DIR, `${slug}.mp4`);
		const tr = Date.now();
		let lastLog = 0;
		await renderMedia({
			composition,
			serveUrl,
			codec: 'h264',
			audioCodec: 'aac',
			enforceAudioTrack: true, // silent AAC track when there is no narration
			crf: Number(values.crf),
			imageFormat: 'jpeg',
			jpegQuality: 92,
			pixelFormat: 'yuv420p',
			outputLocation: mp4Path,
			inputProps,
			concurrency: values.concurrency ? Number(values.concurrency) : null,
			onProgress: ({progress, renderedFrames, encodedFrames}) => {
				const now = Date.now();
				if (now - lastLog > 5000 || progress === 1) {
					lastLog = now;
					console.log(`   ${Math.round(progress * 100)}%  rendered ${renderedFrames}  encoded ${encodedFrames}/${composition.durationInFrames}`);
				}
			},
		});
		const secs = (Date.now() - tr) / 1000;
		const meta = await probe(mp4Path);
		const line = `${slug}: ${fmtSec(meta.durationSec)} (${meta.durationSec.toFixed(2)}s) ${meta.width}x${meta.height}@${meta.fps} ${meta.videoCodec}/${meta.audioCodec ?? 'no audio'} ${fmtBytes(meta.sizeBytes)}, rendered in ${secs.toFixed(0)}s`;
		console.log(`   video   -> ${path.relative(ROOT, mp4Path)}\n   ${line}`);
		summary.push(line);
	}
	// bundle() leaves a ~50 MB copy of the site (incl. public/) in the temp dir; remove it.
	fs.rmSync(serveUrl, {recursive: true, force: true});
	console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
	summary.forEach((s) => console.log(`  ${s}`));
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
