// Lesson-wide layers: animated background, header/progress chrome, scene
// enter/exit shell and burned-in captions.
import React from 'react';
import {AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {useSceneConfig} from '../scene-context';
import {clamp, enter} from '../lib/anim';
import type {Cue} from '../timing';
import {alpha, useTheme} from '../theme';

export const Background: React.FC = () => {
	const frame = useCurrentFrame();
	const theme = useTheme();
	const t = frame / 30;
	const blob = (x: number, y: number, r: number, color: string, a: number) =>
		`radial-gradient(circle ${r}px at ${x}% ${y}%, ${alpha(color, a)}, transparent 70%)`;
	const b1 = blob(18 + Math.sin(t * 0.21) * 6, 22 + Math.cos(t * 0.17) * 6, 820, theme.accent, 0.22);
	const b2 = blob(84 + Math.cos(t * 0.15) * 5, 78 + Math.sin(t * 0.19) * 6, 900, theme.accent2, 0.12);
	const b3 = blob(70 + Math.sin(t * 0.11) * 8, 8 + Math.cos(t * 0.13) * 4, 600, theme.accent3, 0.07);
	return (
		<AbsoluteFill style={{background: `${b1}, ${b2}, ${b3}, linear-gradient(160deg, ${theme.backgroundAlt} 0%, ${theme.background} 55%)`}}>
			<AbsoluteFill
				style={{
					backgroundImage: `radial-gradient(ellipse 80% 75% at 50% 45%, transparent 40%, ${alpha(theme.background, 0.85)} 100%), linear-gradient(${alpha(theme.text, 0.03)} 1.5px, transparent 1.5px), linear-gradient(90deg, ${alpha(theme.text, 0.03)} 1.5px, transparent 1.5px)`,
					backgroundSize: '100% 100%, 80px 80px, 80px 80px',
				}}
			/>
		</AbsoluteFill>
	);
};

/** Thin lesson progress bar plus a header chip (course · lesson) on content scenes. */
export const Chrome: React.FC<{
	label?: string;
	showHeader: boolean;
	sceneNumber: number;
	sceneCount: number;
	/** Global frame where this scene starts and the lesson length, for the progress bar. */
	offset: number;
	total: number;
}> = ({
	label,
	showHeader,
	sceneNumber,
	sceneCount,
	offset,
	total,
}) => {
	const frame = useCurrentFrame();
	const theme = useTheme();
	const p = Math.min(1, (offset + frame) / Math.max(1, total - 1));
	const pHeader = enter(frame, 30, 6);
	return (
		<AbsoluteFill style={{pointerEvents: 'none'}}>
			<div style={{position: 'absolute', left: 0, top: 0, right: 0, height: 6, background: alpha(theme.text, 0.06)}}>
				<div
					style={{
						width: `${p * 100}%`,
						height: '100%',
						background: `linear-gradient(90deg, ${theme.accent}, ${theme.accent2})`,
						boxShadow: `0 0 18px ${alpha(theme.accent2, 0.6)}`,
					}}
				/>
			</div>
			{showHeader && label ? (
				<div
					style={{
						position: 'absolute',
						top: 40,
						left: 140,
						right: 140,
						display: 'flex',
						justifyContent: 'space-between',
						alignItems: 'center',
						fontSize: 22,
						fontWeight: 600,
						color: alpha(theme.muted, 0.9),
						letterSpacing: '0.02em',
						opacity: pHeader,
					}}
				>
					<span>{label}</span>
					<span style={{fontFamily: theme.monoFamily, fontWeight: 500}}>
						{String(sceneNumber).padStart(2, '0')} / {String(sceneCount).padStart(2, '0')}
					</span>
				</div>
			) : null}
		</AbsoluteFill>
	);
};

/** Fades/rises each scene in and fades it out at its end. */
export const SceneShell: React.FC<{children: React.ReactNode; exitFrames?: number}> = ({children, exitFrames = 10}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const pin = enter(frame, fps, 0, 16);
	const out = interpolate(frame, [durationInFrames - exitFrames, durationInFrames - 1], [1, 0], clamp);
	return (
		<AbsoluteFill style={{opacity: Math.min(pin, out), transform: `scale(${0.985 + 0.015 * pin}) translateY(${(1 - out) * -12}px)`}}>
			{children}
		</AbsoluteFill>
	);
};

export const Captions: React.FC<{cues: Cue[]}> = ({cues}) => {
	const frame = useCurrentFrame();
	const theme = useTheme();
	const idx = cues.findIndex((c) => frame >= c.start && frame < c.end);
	if (idx === -1) return null;
	const cue = cues[idx];
	const prev = cues[idx - 1];
	const next = cues[idx + 1];
	// Box fades only at gaps; text crossfades between contiguous cues.
	const boxIn = prev && prev.end === cue.start ? 1 : interpolate(frame, [cue.start, cue.start + 6], [0, 1], clamp);
	const boxOut = next && next.start === cue.end ? 1 : interpolate(frame, [cue.end - 6, cue.end], [1, 0], clamp);
	const textIn = interpolate(frame, [cue.start, cue.start + 5], [0, 1], clamp);
	return (
		<AbsoluteFill style={{justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 54, pointerEvents: 'none'}}>
			<div
				style={{
					opacity: Math.min(boxIn, boxOut),
					maxWidth: 1580,
					padding: '18px 36px',
					borderRadius: 18,
					background: alpha('#04060E', 0.82),
					border: `1.5px solid ${alpha(theme.text, 0.1)}`,
					boxShadow: `0 12px 40px ${alpha('#000000', 0.45)}`,
				}}
			>
				<div
					style={{
						opacity: textIn,
						fontSize: 40,
						lineHeight: 1.32,
						fontWeight: 500,
						color: '#FFFFFF',
						textAlign: 'center',
						textWrap: 'balance',
					}}
				>
					{cue.text}
				</div>
			</div>
		</AbsoluteFill>
	);
};
