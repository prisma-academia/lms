// npm run probe -- out/<slug>.mp4 [...]   Prints duration/size/codecs using Remotion's bundled ffprobe.
import {fmtBytes, probe} from './lib';

async function main() {
	for (const file of process.argv.slice(2)) {
		const p = await probe(file);
		console.log(`${file}: ${p.durationSec.toFixed(2)}s ${p.width ?? '-'}x${p.height ?? '-'} @${p.fps ?? '-'}fps ${p.videoCodec ?? 'no video'}/${p.audioCodec ?? 'no audio'} ${fmtBytes(p.sizeBytes)}`);
	}
}
main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
