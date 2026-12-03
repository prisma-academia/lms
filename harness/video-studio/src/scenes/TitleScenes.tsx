// title, outro, quote and callout scenes.
import React from 'react';
import {AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {Chip, Kicker, LAYOUT} from '../components/ui';
import {clamp, enter, pop, progress, rise} from '../lib/anim';
import type {SceneOf} from '../schema';
import {alpha, useTheme} from '../theme';

/** Words rise in one after another. */
export const WordReveal: React.FC<{text: string; delay?: number; every?: number; style?: React.CSSProperties}> = ({
	text,
	delay = 0,
	every = 3,
	style,
}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	return (
		<div style={style}>
			{text.split(' ').map((word, i) => {
				const p = enter(frame, fps, delay + i * every, 20);
				return (
					<span key={i} style={{display: 'inline-block', whiteSpace: 'pre', ...rise(p, 40)}}>
						{word}
						{' '}
					</span>
				);
			})}
		</div>
	);
};

/** Hub-and-spoke orbit graphic (an MCP host with servers around it). */
const Orbit: React.FC<{cx: number; cy: number; r: number; delay?: number}> = ({cx, cy, r, delay = 0}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	const rot = frame * 0.12;
	const colors = [theme.accent, theme.accent2, theme.accent3, theme.accent2, theme.accent];
	const pRing = enter(frame, fps, delay, 40);
	return (
		<svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
			{[1, 0.7, 0.42].map((k, i) => (
				<circle
					key={k}
					cx={cx}
					cy={cy}
					r={r * k * (0.85 + 0.15 * pRing)}
					fill="none"
					stroke={alpha(theme.text, 0.08 + i * 0.03)}
					strokeWidth={2}
					strokeDasharray={i === 0 ? '4 14' : undefined}
					opacity={pRing}
				/>
			))}
			{colors.map((c, i) => {
				const p = pop(frame, fps, delay + 10 + i * 5);
				const ang = ((i / colors.length) * 360 + rot * (i % 2 ? 1 : 0.7)) * (Math.PI / 180);
				const rr = r * (i % 2 ? 0.7 : 1);
				const x = cx + Math.cos(ang) * rr;
				const y = cy + Math.sin(ang) * rr;
				return (
					<g key={i} opacity={Math.min(1, p)}>
						<line x1={cx} y1={cy} x2={x} y2={y} stroke={alpha(c, 0.35)} strokeWidth={2.5} />
						<circle cx={x} cy={y} r={30 * p} fill={alpha(c, 0.18)} />
						<circle cx={x} cy={y} r={13 * p} fill={c} />
					</g>
				);
			})}
			<circle cx={cx} cy={cy} r={86 * pRing} fill={alpha(theme.accent, 0.16)} />
			<circle cx={cx} cy={cy} r={54 * pRing} fill={theme.accent} />
			<circle cx={cx} cy={cy} r={22 * pRing} fill={theme.background} />
		</svg>
	);
};

export const TitleScene: React.FC<{scene: SceneOf<'title'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	const pk = enter(frame, fps, 4);
	const ps = enter(frame, fps, 22);
	const line = progress(frame, 14, 30);
	return (
		<AbsoluteFill>
			<Orbit cx={1480} cy={470} r={280} delay={6} />
			<div style={{position: 'absolute', left: LAYOUT.padX, top: 0, bottom: 200, width: 1080, display: 'flex', flexDirection: 'column', justifyContent: 'center'}}>
				{scene.kicker ? <Kicker text={scene.kicker} style={{...rise(pk, 20), marginBottom: 30}} /> : null}
				<WordReveal
					text={scene.title}
					delay={8}
					style={{fontSize: scene.title.length > 40 ? 92 : 112, fontWeight: 800, lineHeight: 1.02, letterSpacing: '-0.035em', color: theme.text}}
				/>
				<div
					style={{
						height: 6,
						width: 220 * line,
						borderRadius: 3,
						margin: '40px 0 34px',
						background: `linear-gradient(90deg, ${theme.accent}, ${theme.accent2})`,
					}}
				/>
				{scene.subtitle ? (
					<div style={{...rise(ps, 24), fontSize: 44, fontWeight: 500, lineHeight: 1.3, color: theme.muted, maxWidth: 1000}}>{scene.subtitle}</div>
				) : null}
				{scene.meta?.length ? (
					<div style={{display: 'flex', gap: 16, marginTop: 40, flexWrap: 'wrap'}}>
						{scene.meta.map((m, i) => (
							<Chip key={m} text={m} color={i % 2 ? theme.accent2 : theme.accent} style={rise(enter(frame, fps, 30 + i * 5), 20)} />
						))}
					</div>
				) : null}
			</div>
		</AbsoluteFill>
	);
};

export const OutroScene: React.FC<{scene: SceneOf<'outro'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	const pc = pop(frame, fps, 4);
	const check = progress(frame, 14, 18);
	const pt = enter(frame, fps, 12);
	const ps = enter(frame, fps, 20);
	const pn = enter(frame, fps, 32);
	return (
		<AbsoluteFill style={{alignItems: 'center', justifyContent: 'center', paddingBottom: 160}}>
			<svg width={150} height={150} viewBox="0 0 150 150" style={{transform: `scale(${pc})`, marginBottom: 36}}>
				<circle cx={75} cy={75} r={70} fill={alpha(theme.success, 0.15)} stroke={theme.success} strokeWidth={5} />
				<path
					d="M45 78 L66 98 L106 54"
					fill="none"
					stroke={theme.success}
					strokeWidth={10}
					strokeLinecap="round"
					strokeLinejoin="round"
					strokeDasharray={100}
					strokeDashoffset={100 * (1 - check)}
				/>
			</svg>
			{scene.kicker ? <Kicker text={scene.kicker} color={theme.success} style={{...rise(pt, 16), marginBottom: 22}} /> : null}
			<div style={{...rise(pt, 30), fontSize: 92, fontWeight: 800, letterSpacing: '-0.03em', color: theme.text, textAlign: 'center', maxWidth: 1500, lineHeight: 1.05}}>
				{scene.title}
			</div>
			{scene.subtitle ? (
				<div style={{...rise(ps, 24), fontSize: 40, color: theme.muted, marginTop: 26, textAlign: 'center', maxWidth: 1300, lineHeight: 1.3}}>{scene.subtitle}</div>
			) : null}
			{scene.next ? (
				<div
					style={{
						...rise(pn, 24),
						marginTop: 54,
						display: 'flex',
						alignItems: 'center',
						gap: 22,
						padding: '22px 34px',
						borderRadius: 20,
						background: alpha(theme.surface, 0.9),
						border: `2px solid ${alpha(theme.accent, 0.45)}`,
					}}
				>
					<span style={{fontSize: 24, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', color: theme.accent2}}>Up next</span>
					<span style={{fontSize: 36, fontWeight: 600, color: theme.text}}>{scene.next}</span>
					<span style={{fontSize: 36, color: theme.accent, transform: `translateX(${Math.sin(frame / 8) * 4}px)`}}>{'→'}</span>
				</div>
			) : null}
		</AbsoluteFill>
	);
};

export const QuoteScene: React.FC<{scene: SceneOf<'quote'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	const pq = pop(frame, fps, 2);
	const words = scene.text.split(' ').length;
	const pa = enter(frame, fps, 10 + Math.min(words, 40) * 2);
	const size = scene.text.length > 160 ? 54 : scene.text.length > 90 ? 64 : 76;
	return (
		<AbsoluteFill style={{justifyContent: 'center', paddingLeft: 220, paddingRight: 220, paddingBottom: 180}}>
			<div
				style={{
					position: 'absolute',
					left: 120,
					top: 150,
					fontSize: 360,
					lineHeight: 1,
					fontWeight: 800,
					color: alpha(theme.accent, 0.35),
					transform: `scale(${pq})`,
					transformOrigin: 'top left',
				}}
			>
				{'“'}
			</div>
			<WordReveal text={scene.text} delay={8} every={2} style={{fontSize: size, fontWeight: 650, lineHeight: 1.25, letterSpacing: '-0.015em', color: theme.text}} />
			{scene.attribution ? (
				<div style={{...rise(pa, 20), marginTop: 44, fontSize: 34, fontWeight: 600, color: theme.accent2}}>{'— '}{scene.attribution}</div>
			) : null}
		</AbsoluteFill>
	);
};

const CalloutIcon: React.FC<{variant: string; color: string}> = ({variant, color}) => {
	const s = {fill: 'none', stroke: color, strokeWidth: 7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const};
	return (
		<svg width={110} height={110} viewBox="0 0 110 110">
			{variant === 'warning' ? (
				<>
					<path d="M55 12 L102 94 L8 94 Z" {...s} />
					<path d="M55 42 L55 64" {...s} />
					<circle cx={55} cy={79} r={4.5} fill={color} />
				</>
			) : variant === 'tip' ? (
				<>
					<path d="M55 10 L66 42 L100 44 L73 64 L83 97 L55 78 L27 97 L37 64 L10 44 L44 42 Z" {...s} />
				</>
			) : (
				<>
					<circle cx={55} cy={55} r={46} {...s} />
					<path d={variant === 'note' ? 'M36 42 L74 42 M36 56 L74 56 M36 70 L60 70' : 'M55 50 L55 78'} {...s} />
					{variant === 'note' ? null : <circle cx={55} cy={34} r={5} fill={color} />}
				</>
			)}
		</svg>
	);
};

export const CalloutScene: React.FC<{scene: SceneOf<'callout'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	const variant = scene.variant ?? 'info';
	const color = variant === 'warning' ? theme.warning : variant === 'tip' ? theme.success : variant === 'note' ? theme.accent2 : theme.accent;
	const label = {info: 'Key idea', tip: 'Pro tip', warning: 'Watch out', note: 'Note'}[variant];
	const pc = enter(frame, fps, 0, 26);
	const pi = pop(frame, fps, 8);
	const bar = interpolate(frame, [6, 30], [0, 1], clamp);
	return (
		<AbsoluteFill style={{alignItems: 'center', justifyContent: 'center', paddingBottom: 170}}>
			<div
				style={{
					...rise(pc, 40),
					width: 1500,
					display: 'flex',
					gap: 52,
					padding: '64px 72px',
					borderRadius: 32,
					background: `linear-gradient(135deg, ${alpha(color, 0.14)}, ${alpha(theme.surface, 0.92)} 55%)`,
					border: `2px solid ${alpha(color, 0.45)}`,
					boxShadow: `0 30px 60px ${alpha('#000000', 0.45)}`,
					position: 'relative',
					overflow: 'hidden',
				}}
			>
				<div style={{position: 'absolute', left: 0, top: 0, bottom: 0, width: 10, background: color, transform: `scaleY(${bar})`, transformOrigin: 'top'}} />
				<div style={{transform: `scale(${pi})`, flexShrink: 0}}>
					<CalloutIcon variant={variant} color={color} />
				</div>
				<div style={{flex: 1}}>
					<div style={{fontSize: 26, fontWeight: 700, letterSpacing: '0.16em', textTransform: 'uppercase', color}}>{label}</div>
					<div style={{fontSize: 62, fontWeight: 800, color: theme.text, lineHeight: 1.1, marginTop: 14, letterSpacing: '-0.02em'}}>{scene.title}</div>
					{scene.text ? (
						<div style={{...rise(enter(frame, fps, 14), 20), fontSize: 38, color: theme.muted, lineHeight: 1.4, marginTop: 24}}>{scene.text}</div>
					) : null}
					{scene.points?.map((pt, i) => (
						<div key={i} style={{...rise(enter(frame, fps, 22 + i * 8), 20), display: 'flex', gap: 18, alignItems: 'baseline', marginTop: 18, fontSize: 36, color: theme.text}}>
							<span style={{color, fontWeight: 800}}>{'•'}</span>
							<span>{pt}</span>
						</div>
					))}
				</div>
			</div>
		</AbsoluteFill>
	);
};
