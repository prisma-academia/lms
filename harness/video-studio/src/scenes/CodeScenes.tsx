// code and terminal scenes.
import React from 'react';
import {AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {useSceneConfig} from '../scene-context';
import {CONTENT_WIDTH, LAYOUT, SceneHeading, WindowFrame, contentTopFor} from '../components/ui';
import {clamp, enter, progress, rise} from '../lib/anim';
import {type Language, type Token, tokenColors, tokenizeLines} from '../lib/highlight';
import type {SceneOf} from '../schema';
import {asText} from '../timing';
import {alpha, useTheme} from '../theme';

const CHAR_W = 0.602; // JetBrains Mono advance width in em

const TokenLine: React.FC<{tokens: Token[]; colors: Record<string, string>; chars?: number}> = ({tokens, colors, chars}) => {
	let left = chars ?? Infinity;
	const out: React.ReactNode[] = [];
	tokens.forEach((t, i) => {
		if (left <= 0) return;
		const text = t.text.length > left ? t.text.slice(0, left) : t.text;
		left -= text.length;
		out.push(
			<span key={i} style={{color: colors[t.kind], fontStyle: t.kind === 'comment' ? 'italic' : undefined}}>
				{text}
			</span>,
		);
	});
	return <>{out}</>;
};

const Cursor: React.FC<{size: number; color: string}> = ({size, color}) => {
	const frame = useCurrentFrame();
	const on = Math.floor(frame / 15) % 2 === 0;
	return <span style={{display: 'inline-block', width: size * 0.58, height: size * 1.1, marginBottom: -size * 0.18, background: color, opacity: on ? 0.9 : 0}} />;
};

export const CodeScene: React.FC<{scene: SceneOf<'code'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const theme = useTheme();
	const colors = tokenColors(theme);
	const lang = (scene.language ?? 'ts') as Language;
	const source = asText(scene.code).replace(/\s+$/, '');
	const lines = tokenizeLines(source, lang);
	const rawLines = source.split('\n');
	const n = lines.length;
	const maxLen = Math.max(...rawLines.map((l) => l.length), 10);

	const highlights = scene.highlights ?? [];
	const hasNotes = highlights.some((h) => h.note);
	const top = contentTopFor(scene.kicker, scene.heading);
	const avail = LAYOUT.contentBottom - top;
	const bar = 52;
	const pad = 26;
	const digits = String(n).length;
	const charsWide = maxLen + digits + 2;
	const sideW = 470;
	const sideGap = 44;
	const fsFor = (panelWidth: number) => (panelWidth - pad * 2 - 30) / (charsWide * CHAR_W);
	const fsH = (avail - bar - pad * 2) / (n * 1.5);
	// Notes sit beside the code when the code still gets >= 24px there; otherwise they float next to the highlight.
	const sideNotes = hasNotes && Math.min(fsFor(CONTENT_WIDTH - sideW - sideGap), Math.max(fsH, 22)) >= 22;
	const panelW = sideNotes ? CONTENT_WIDTH - sideW - sideGap : CONTENT_WIDTH;
	const fsW = fsFor(panelW);
	let fs = Math.floor(Math.min(34, fsW, fsH));
	let scrolling = false;
	if (fs < 22) {
		// Too many lines to fit at a readable size: keep the size and scroll instead.
		fs = Math.floor(Math.max(18, Math.min(fsW, 26)));
		scrolling = n * fs * 1.5 > avail - bar - pad * 2;
	}
	const lh = fs * 1.5;
	const gutter = (digits + 1.2) * fs * CHAR_W;
	const panelH = scrolling ? avail : Math.min(avail, n * lh + pad * 2 + bar);
	const panelTop = top + (avail - panelH) / 2;
	const viewH = panelH - bar - pad * 2;
	const visibleLines = Math.max(1, Math.floor(viewH / lh));

	// Reveal timing.
	const mode = scene.reveal ?? 'lines';
	const revealStart = 10;
	const revealLen =
		mode === 'all' ? 0 : mode === 'lines' ? Math.min(durationInFrames * 0.45, n * fps * 0.32) : Math.min(durationInFrames * 0.5, (source.length / 45) * fps);
	const lineAt = (i: number) => revealStart + (n <= 1 ? 0 : (i / (n - 1)) * revealLen * 0.92);
	const charsAt = (f: number) => (mode === 'type' ? Math.floor(interpolate(f, [revealStart, revealStart + revealLen], [0, source.length], clamp)) : Infinity);
	const charsShown = charsAt(frame);
	const lineOffsets = rawLines.map((_, i) => rawLines.slice(0, i).reduce((s, l) => s + l.length + 1, 0));

	// Highlight timing.
	const hlStartDefault = revealStart + revealLen + fps * 0.4;
	const hlWindow = durationInFrames * 0.97 - hlStartDefault;
	const hlTimes = highlights.map((h, i) => (h.atSec !== undefined ? h.atSec * fps : hlStartDefault + (i * hlWindow) / Math.max(1, highlights.length)));
	const activeAt = (f: number) => {
		let a = -1;
		hlTimes.forEach((t, i) => {
			if (f >= t) a = i;
		});
		return a;
	};
	const active = activeAt(frame);
	const hl = active >= 0 ? highlights[active] : undefined;
	const hlFrom = hl ? hl.from : 0;
	const hlTo = hl ? (hl.to ?? hl.from) : 0;
	const hlP = active >= 0 ? progress(frame, hlTimes[active], 12) : 0;
	const dimAmount = active >= 0 ? interpolate(frame, [hlTimes[0], hlTimes[0] + 10], [0, 1], clamp) : 0;

	// Scroll (in lines): follow the reveal, then centre each highlight. Moving average = smooth glide.
	const scrollTarget = (f: number) => {
		if (!scrolling) return 0;
		const maxScroll = n - visibleLines;
		const a = activeAt(f);
		let focus: number;
		if (a >= 0) {
			const h = highlights[a];
			focus = (h.from + (h.to ?? h.from)) / 2 - 0.5 - visibleLines / 2;
		} else {
			let latest = n - 1;
			if (mode === 'lines') latest = rawLines.findIndex((_, i) => lineAt(i) > f) - 1;
			if (mode === 'type') latest = lineOffsets.findIndex((o) => o > charsAt(f)) - 1;
			if (latest < -1) latest = n - 1;
			focus = latest - visibleLines + 2;
		}
		return Math.max(0, Math.min(maxScroll, focus));
	};
	let scrollLines = 0;
	if (scrolling) {
		const smooth = 14;
		for (let k = 0; k < smooth; k++) scrollLines += scrollTarget(frame - k);
		scrollLines /= smooth;
	}
	const scrollPx = scrollLines * lh;

	// Floating note placement (when not beside the code): below the band if it fits, else above.
	const noteW = 600;
	const noteLines = hl?.note ? Math.ceil((hl.note.length * 34 * 0.5) / (noteW - 60)) : 0;
	const noteH = 26 * 2 + 32 + noteLines * 34 * 1.3;
	const bandTop = pad + (hlFrom - 1) * lh - scrollPx;
	const bandBottom = bandTop + (hlTo - hlFrom + 1) * lh;
	const below = bandBottom + 14 + noteH <= viewH + pad * 2;
	const floatTop = below ? bandBottom + 14 : Math.max(8, bandTop - 14 - noteH);

	const noteCard = (style: React.CSSProperties) =>
		hl?.note ? (
			<div
				key={active}
				style={{
					position: 'absolute',
					...rise(hlP, 24),
					padding: '24px 30px',
					borderRadius: 20,
					background: alpha(theme.surface, 0.97),
					border: `2px solid ${alpha(theme.accent, 0.55)}`,
					boxShadow: `0 24px 70px ${alpha('#000000', 0.5)}`,
					fontFamily: theme.fontFamily,
					...style,
				}}
			>
				<div style={{fontSize: 22, fontFamily: theme.monoFamily, color: theme.accent, marginBottom: 8, lineHeight: 1.3}}>
					{hlFrom === hlTo ? `line ${hlFrom}` : `lines ${hlFrom}–${hlTo}`}
				</div>
				<div style={{fontSize: 34, lineHeight: 1.3, color: theme.text, fontWeight: 600, whiteSpace: 'normal'}}>{hl.note}</div>
			</div>
		) : null;

	const panelP = enter(frame, fps, 0, 24);
	return (
		<AbsoluteFill>
			<SceneHeading kicker={scene.kicker} text={scene.heading} />
			<div style={{position: 'absolute', left: LAYOUT.padX, top: panelTop, ...rise(panelP, 40)}}>
				<WindowFrame title={scene.filename} width={panelW} height={panelH} barHeight={bar}>
					<div style={{position: 'absolute', inset: 0, overflow: 'hidden', fontFamily: theme.monoFamily, fontSize: fs, lineHeight: `${lh}px`, fontVariantLigatures: 'none'}}>
						<div style={{position: 'absolute', left: 0, right: 0, top: 0, padding: pad, transform: `translateY(${-scrollPx}px)`}}>
							{hl ? (
								<div
									style={{
										position: 'absolute',
										left: 0,
										right: 0,
										top: pad + (hlFrom - 1) * lh - 2,
										height: (hlTo - hlFrom + 1) * lh + 4,
										background: alpha(theme.accent, 0.16),
										borderLeft: `6px solid ${theme.accent}`,
										transform: `scaleX(${hlP})`,
										transformOrigin: 'left',
									}}
								/>
							) : null}
							{lines.map((toks, i) => {
								const lineNo = i + 1;
								const shown = mode === 'lines' ? progress(frame, lineAt(i), 8) : 1;
								const lineStart = lineOffsets[i];
								const chars = mode === 'type' ? Math.max(0, Math.min(rawLines[i].length, charsShown - lineStart)) : undefined;
								const typingThis = mode === 'type' && charsShown >= lineStart && charsShown < lineStart + rawLines[i].length + 1;
								if (mode === 'type' && charsShown < lineStart) return <div key={i} style={{height: lh}} />;
								const inHl = hl ? lineNo >= hlFrom && lineNo <= hlTo : true;
								const opacity = shown * (inHl ? 1 : 1 - 0.62 * dimAmount);
								return (
									<div key={i} style={{display: 'flex', height: lh, whiteSpace: 'pre', opacity, transform: `translateX(${(1 - shown) * 24}px)`, position: 'relative'}}>
										<span style={{width: gutter, flexShrink: 0, color: alpha(theme.muted, 0.5), textAlign: 'right', paddingRight: fs * 0.9}}>{lineNo}</span>
										<span>
											<TokenLine tokens={toks} colors={colors} chars={chars} />
											{typingThis && frame < revealStart + revealLen + fps ? <Cursor size={fs} color={theme.accent2} /> : null}
										</span>
									</div>
								);
							})}
						</div>
						{!sideNotes ? noteCard({right: 28, top: floatTop, width: noteW}) : null}
					</div>
				</WindowFrame>
			</div>
			{sideNotes
				? noteCard({
						left: LAYOUT.padX + panelW + sideGap,
						width: sideW,
						top: Math.min(LAYOUT.contentBottom - noteH, Math.max(top, panelTop + bar + (bandTop + bandBottom) / 2 - noteH / 2)),
					})
				: null}
		</AbsoluteFill>
	);
};

type TermLine = {kind: 'cmd' | 'out'; text: string; chars: number; typing: boolean};

const outColor = (line: string, theme: ReturnType<typeof useTheme>) => {
	const t = line.trim();
	if (/^(✓|✔|ok\b|PASS|success|Done|ready)/i.test(t)) return theme.success;
	if (/^(✗|×|error|err!|fail)/i.test(t)) return theme.danger;
	if (/^(warn|⚠)/i.test(t)) return theme.warning;
	if (/^(#|\/\/|>)/.test(t)) return theme.muted;
	return '#D7DCF0';
};

export const TerminalScene: React.FC<{scene: SceneOf<'terminal'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const theme = useTheme();
	const colors = tokenColors(theme);
	const prompt = scene.prompt ?? '$';
	const cps = scene.typingCps ?? 26;

	// Build the timeline in frames, then squeeze it if it overruns the scene.
	type Ev = {step: number; typeStart: number; typeEnd: number; outStart: number; outLines: string[]; end: number};
	const evs: Ev[] = [];
	let t = 12;
	scene.steps.forEach((s, i) => {
		const outLines = s.output === undefined ? [] : asText(s.output).replace(/\s+$/, '').split('\n');
		const typeStart = t;
		const typeEnd = typeStart + (s.cmd.length / cps) * fps;
		const outStart = typeEnd + 8;
		const end = outStart + outLines.length * 2.5 + (s.pauseSec ?? 0.9) * fps;
		evs.push({step: i, typeStart, typeEnd, outStart, outLines, end});
		t = end;
	});
	const k = Math.min(1, (durationInFrames * 0.92) / t);
	const f = frame / k; // scaled clock

	const lines: TermLine[] = [];
	let idle = true;
	for (const ev of evs) {
		if (f < ev.typeStart) break;
		const cmd = scene.steps[ev.step].cmd;
		const chars = Math.floor(interpolate(f, [ev.typeStart, ev.typeEnd], [0, cmd.length], clamp));
		const typing = f < ev.outStart;
		lines.push({kind: 'cmd', text: cmd, chars, typing});
		idle = !typing;
		ev.outLines.forEach((ol, j) => {
			if (f >= ev.outStart + j * 2.5) lines.push({kind: 'out', text: ol, chars: ol.length, typing: false});
		});
		if (f < ev.outStart + ev.outLines.length * 2.5) idle = false;
	}
	if (idle) lines.push({kind: 'cmd', text: '', chars: 0, typing: true});

	const top = contentTopFor(scene.kicker, scene.heading);
	const avail = LAYOUT.contentBottom - top;
	const pad = 30;
	// Shrink the font (30px down to 20px) so the longest line fits without clipping.
	const longest = Math.max(
		...scene.steps.map((s) => prompt.length + 1 + s.cmd.length),
		...evs.flatMap((e) => e.outLines.map((l) => l.length)),
	);
	const fs = Math.max(20, Math.min(30, Math.floor((CONTENT_WIDTH - pad * 2 - 20) / ((longest + 1) * CHAR_W))));
	const lh = fs * 1.5;
	const maxLines = Math.floor((avail - 52 - pad * 2) / lh);
	const visible = lines.slice(-maxLines);
	const panelP = enter(frame, fps, 0, 24);
	return (
		<AbsoluteFill>
			<SceneHeading kicker={scene.kicker} text={scene.heading} />
			<div style={{position: 'absolute', left: LAYOUT.padX, top, ...rise(panelP, 40)}}>
				<WindowFrame title={scene.title ?? 'Terminal'} width={CONTENT_WIDTH} height={avail}>
					<div style={{position: 'absolute', inset: 0, padding: pad, fontFamily: theme.monoFamily, fontSize: fs, lineHeight: `${lh}px`, overflow: 'hidden', fontVariantLigatures: 'none'}}>
						{visible.map((l, i) =>
							l.kind === 'cmd' ? (
								<div key={i} style={{whiteSpace: 'pre', height: lh}}>
									<span style={{color: theme.accent2, fontWeight: 700}}>{prompt} </span>
									<TokenLine tokens={tokenizeLines(l.text, 'bash')[0] ?? []} colors={colors} chars={l.chars} />
									{l.typing ? <Cursor size={fs} color={theme.text} /> : null}
								</div>
							) : (
								<div key={i} style={{whiteSpace: 'pre', height: lh, color: outColor(l.text, theme)}}>
									{/^\s*[{["]/.test(l.text) ? <TokenLine tokens={tokenizeLines(l.text, 'json')[0] ?? []} colors={colors} /> : l.text}
								</div>
							),
						)}
					</div>
				</WindowFrame>
			</div>
		</AbsoluteFill>
	);
};
