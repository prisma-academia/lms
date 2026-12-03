// npm run validate [-- scripts/<slug>.json ...]   (default: every scripts/*.json)
// Schema-checks scripts and prints per-scene timing and caption pacing, without rendering.
import fs from 'node:fs';
import path from 'node:path';
import {FPS, buildCues, layoutScenes, totalFrames} from '../src/timing';
import {SCRIPTS_DIR, fmtSec, loadScript, resolveScriptPath, slugOf} from './lib';

const args = process.argv.slice(2);
const files = args.length ? args.map(resolveScriptPath) : fs.readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.json')).map((f) => path.join(SCRIPTS_DIR, f));
let failed = 0;
for (const file of files) {
	try {
		const lesson = loadScript(file);
		const cues = buildCues(lesson.scenes);
		console.log(`OK  ${slugOf(file)}  ${lesson.scenes.length} scenes  ${fmtSec(totalFrames(lesson) / FPS)}  ${cues.length} caption cues`);
		for (const slot of layoutScenes(lesson.scenes)) {
			const words = slot.scene.caption.split(/\s+/).filter(Boolean).length;
			const wps = words / slot.scene.durationSec;
			const warn = wps > 2.9 ? '  <- caption too long for the scene (aim for <= 2.6 words/s)' : '';
			console.log(`    ${String(slot.index + 1).padStart(2)}. ${slot.scene.type.padEnd(8)} ${String(slot.scene.durationSec).padStart(5)}s  ${words} words (${wps.toFixed(1)} w/s)${warn}`);
		}
	} catch (e) {
		failed++;
		console.error(`ERR ${(e as Error).message}`);
	}
}
process.exit(failed ? 1 : 0);
