// npm run sheet -- out/checks/<slug> [--per 4]
// Tiles the PNG stills in a folder into 1920x1080 contact sheets (2x2 by default, 3x3 with --per 9)
// so an agent can review a whole lesson in a few images. Uses the local Chrome via playwright-core.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright-core';

async function main() {
	const {values, positionals} = parseArgs({allowPositionals: true, options: {per: {type: 'string', default: '4'}, browser: {type: 'string', default: 'chrome'}}});
	const dir = positionals[0];
	if (!dir) throw new Error('Usage: npm run sheet -- out/checks/<slug> [--per 4|9]');
	const per = Number(values.per) === 9 ? 9 : 4;
	const cols = per === 9 ? 3 : 2;
	const files = fs.readdirSync(dir).filter((f) => f.endsWith('.png') && !f.startsWith('sheet-')).sort();
	const browser = await chromium.launch({channel: values.browser, headless: true});
	const page = await browser.newPage({viewport: {width: 1920, height: 1080}});
	for (let s = 0; s * per < files.length; s++) {
		const batch = files.slice(s * per, s * per + per);
		const cells = batch
			.map((f) => {
				const b64 = fs.readFileSync(path.join(dir, f)).toString('base64');
				return `<figure><img src="data:image/png;base64,${b64}"><figcaption>${f}</figcaption></figure>`;
			})
			.join('');
		await page.setContent(
			`<style>body{margin:0;background:#222;display:grid;grid-template-columns:repeat(${cols},1fr);gap:4px;font:14px sans-serif;color:#fff}figure{margin:0;position:relative}img{width:100%;display:block}figcaption{position:absolute;left:6px;top:6px;background:#000a;padding:2px 6px}</style>${cells}`,
		);
		const out = path.join(dir, `sheet-${s + 1}.png`);
		await page.screenshot({path: out});
		console.log(out);
	}
	await browser.close();
}
main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
