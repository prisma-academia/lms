import React from 'react';
import {useCurrentFrame, useVideoConfig} from 'remotion';
import {enter, rise} from '../lib/anim';
import {alpha, useTheme} from '../theme';

/** Layout grid for 1920x1080. Captions live below CONTENT_BOTTOM. */
export const LAYOUT = {
	padX: 140,
	headingTop: 104,
	contentTop: 300,
	contentBottom: 860,
	width: 1920,
	height: 1080,
} as const;
export const CONTENT_WIDTH = LAYOUT.width - LAYOUT.padX * 2;
export const CONTENT_HEIGHT = LAYOUT.contentBottom - LAYOUT.contentTop;

/**
 * Where content starts below a SceneHeading (estimated: ~40 heading chars per
 * line at 72px). Deterministic, so diagrams/code can size themselves without measuring.
 */
export const contentTopFor = (kicker?: string, heading?: string, maxWidth = 1640) => {
	if (!kicker && !heading) return LAYOUT.headingTop + 40;
	const kh = kicker ? 48 : 0;
	const lines = heading ? Math.max(1, Math.ceil((heading.length * 39) / maxWidth)) : 0;
	return LAYOUT.headingTop + kh + lines * 78 + 52;
};

export const Kicker: React.FC<{text: string; color?: string; style?: React.CSSProperties}> = ({text, color, style}) => {
	const theme = useTheme();
	const c = color ?? theme.accent2;
	return (
		<div
			style={{
				display: 'inline-flex',
				alignItems: 'center',
				gap: 14,
				fontSize: 26,
				fontWeight: 700,
				letterSpacing: '0.16em',
				textTransform: 'uppercase',
				color: c,
				...style,
			}}
		>
			<span style={{width: 34, height: 4, borderRadius: 2, background: c}} />
			{text}
		</div>
	);
};

/** Kicker + large heading at the top-left of a scene, animated in. */
export const SceneHeading: React.FC<{kicker?: string; text?: string; delay?: number}> = ({kicker, text, delay = 0}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	if (!kicker && !text) return null;
	const pk = enter(frame, fps, delay);
	const ph = enter(frame, fps, delay + 5);
	return (
		<div style={{position: 'absolute', left: LAYOUT.padX, right: LAYOUT.padX, top: LAYOUT.headingTop}}>
			{kicker ? <Kicker text={kicker} style={{...rise(pk, 20), marginBottom: 18}} /> : null}
			{text ? (
				<div
					style={{
						...rise(ph, 30),
						fontSize: 72,
						fontWeight: 800,
						letterSpacing: '-0.025em',
						lineHeight: 1.08,
						color: theme.text,
						maxWidth: 1600,
					}}
				>
					{text}
				</div>
			) : null}
		</div>
	);
};

export const Chip: React.FC<{text: string; color?: string; style?: React.CSSProperties}> = ({text, color, style}) => {
	const theme = useTheme();
	const c = color ?? theme.accent;
	return (
		<div
			style={{
				display: 'inline-flex',
				alignItems: 'center',
				padding: '10px 22px',
				borderRadius: 999,
				border: `2px solid ${alpha(c, 0.5)}`,
				background: alpha(c, 0.12),
				color: theme.text,
				fontSize: 26,
				fontWeight: 600,
				...style,
			}}
		>
			{text}
		</div>
	);
};

/** Dark window with a title bar (traffic lights + title). */
export const WindowFrame: React.FC<{
	title?: string;
	width: number;
	height: number;
	background?: string;
	children: React.ReactNode;
	style?: React.CSSProperties;
	barHeight?: number;
}> = ({title, width, height, background, children, style, barHeight = 52}) => {
	const theme = useTheme();
	return (
		<div
			style={{
				width,
				height,
				borderRadius: 22,
				overflow: 'hidden',
				background: background ?? theme.codeBg,
				border: `1.5px solid ${theme.surfaceBorder}`,
				boxShadow: `0 30px 60px ${alpha('#000000', 0.5)}, 0 0 0 1px ${alpha('#ffffff', 0.03)} inset`,
				display: 'flex',
				flexDirection: 'column',
				...style,
			}}
		>
			<div
				style={{
					height: barHeight,
					flexShrink: 0,
					display: 'flex',
					alignItems: 'center',
					padding: '0 22px',
					gap: 10,
					background: alpha(theme.surface, 0.95),
					borderBottom: `1.5px solid ${theme.surfaceBorder}`,
					position: 'relative',
				}}
			>
				{['#FF5F57', '#FEBC2E', '#28C840'].map((c) => (
					<span key={c} style={{width: 16, height: 16, borderRadius: 8, background: c}} />
				))}
				{title ? (
					<div
						style={{
							position: 'absolute',
							left: 0,
							right: 0,
							textAlign: 'center',
							fontFamily: theme.monoFamily,
							fontSize: 22,
							color: theme.muted,
							pointerEvents: 'none',
						}}
					>
						{title}
					</div>
				) : null}
			</div>
			<div style={{flex: 1, position: 'relative', overflow: 'hidden'}}>{children}</div>
		</div>
	);
};
