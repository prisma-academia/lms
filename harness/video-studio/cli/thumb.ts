// npm run thumb -- --title "Building AI Agents with MCP" --subtitle "..." --tag "New course" [--out out/x.png] [--theme theme.json]
// Renders the 1280x720 Thumbnail still.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {bundle} from '@remotion/bundler';
import {renderStill, selectComposition} from '@remotion/renderer';
import {z} from 'zod';
import {thumbnailSchema} from '../src/schema';
import {ENTRY, OUT_DIR, ROOT, fmtBytes} from './lib';

async function main() {
	const {values} = parseArgs({
		options: {
			title: {type: 'string'},
			subtitle: {type: 'string'},
			tag: {type: 'string'},
			out: {type: 'string'},
			theme: {type: 'string'},
		},
	});
	if (!values.title) {
		console.error('Usage: npm run thumb -- --title "..." [--subtitle "..."] [--tag "..."] [--out out/thumb.png] [--theme theme.json]');
		process.exit(1);
	}
	const theme = values.theme ? JSON.parse(fs.readFileSync(path.resolve(values.theme), 'utf8')) : undefined;
	const parsed = thumbnailSchema.safeParse({title: values.title, subtitle: values.subtitle, tag: values.tag, theme});
	if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
	const slug = values.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
	const out = path.resolve(values.out ?? path.join(OUT_DIR, `thumb-${slug}.png`));
	fs.mkdirSync(path.dirname(out), {recursive: true});
	const t0 = Date.now();
	const serveUrl = await bundle({entryPoint: ENTRY, rootDir: ROOT, publicDir: path.join(ROOT, 'public')});
	const inputProps = parsed.data as unknown as Record<string, unknown>;
	const composition = await selectComposition({serveUrl, id: 'Thumbnail', inputProps});
	await renderStill({composition, serveUrl, output: out, inputProps, imageFormat: 'png'});
	fs.rmSync(serveUrl, {recursive: true, force: true});
	console.log(`${path.relative(process.cwd(), out)}  ${composition.width}x${composition.height}  ${fmtBytes(fs.statSync(out).size)}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
