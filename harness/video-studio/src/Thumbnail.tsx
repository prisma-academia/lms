// 1280x720 course/lesson thumbnail still.
import React from 'react';
import {AbsoluteFill} from 'remotion';
import type {ThumbnailProps} from './schema';
import {alpha, resolveTheme} from './theme';
import './fonts';

export const Thumbnail: React.FC<ThumbnailProps> = ({title, subtitle, tag, theme: override}) => {
	const theme = resolveTheme(override);
	const size = title.length > 48 ? 66 : title.length > 28 ? 78 : 92;
	// Static network motif on the right.
	const cx = 1040;
	const cy = 330;
	const nodes = [
		{a: -60, r: 190, c: theme.accent},
		{a: 0, r: 230, c: theme.accent2},
		{a: 60, r: 190, c: theme.accent3},
		{a: 130, r: 210, c: theme.accent2},
		{a: 200, r: 180, c: theme.accent},
	];
	return (
		<AbsoluteFill
			style={{
				fontFamily: theme.fontFamily,
				background: `radial-gradient(circle 520px at 85% 40%, ${alpha(theme.accent, 0.3)}, transparent 70%), radial-gradient(circle 500px at 10% 110%, ${alpha(theme.accent2, 0.18)}, transparent 70%), linear-gradient(150deg, ${theme.backgroundAlt}, ${theme.background} 60%)`,
			}}
		>
			<AbsoluteFill
				style={{
					backgroundImage: `linear-gradient(${alpha(theme.text, 0.04)} 1px, transparent 1px), linear-gradient(90deg, ${alpha(theme.text, 0.04)} 1px, transparent 1px)`,
					backgroundSize: '56px 56px',
				}}
			/>
			<svg width={1280} height={720} style={{position: 'absolute', inset: 0}}>
				{nodes.map((n, i) => {
					const x = cx + Math.cos((n.a * Math.PI) / 180) * n.r;
					const y = cy + Math.sin((n.a * Math.PI) / 180) * n.r;
					return (
						<g key={i}>
							<line x1={cx} y1={cy} x2={x} y2={y} stroke={alpha(n.c, 0.45)} strokeWidth={3} />
							<circle cx={x} cy={y} r={30} fill={alpha(n.c, 0.18)} />
							<circle cx={x} cy={y} r={14} fill={n.c} />
						</g>
					);
				})}
				<circle cx={cx} cy={cy} r={250} fill="none" stroke={alpha(theme.text, 0.08)} strokeWidth={2} strokeDasharray="4 12" />
				<circle cx={cx} cy={cy} r={84} fill={alpha(theme.accent, 0.2)} />
				<circle cx={cx} cy={cy} r={52} fill={theme.accent} />
				<circle cx={cx} cy={cy} r={20} fill={theme.background} />
			</svg>
			<div style={{position: 'absolute', left: 72, top: 64, bottom: 64, width: 780, display: 'flex', flexDirection: 'column', justifyContent: 'center'}}>
				{tag ? (
					<div
						style={{
							alignSelf: 'flex-start',
							padding: '10px 22px',
							borderRadius: 999,
							background: alpha(theme.accent2, 0.14),
							border: `2px solid ${alpha(theme.accent2, 0.6)}`,
							color: theme.accent2,
							fontSize: 24,
							fontWeight: 700,
							letterSpacing: '0.12em',
							textTransform: 'uppercase',
							marginBottom: 30,
						}}
					>
						{tag}
					</div>
				) : null}
				<div style={{fontSize: size, fontWeight: 800, lineHeight: 1.02, letterSpacing: '-0.035em', color: theme.text, textWrap: 'balance'}}>{title}</div>
				<div style={{width: 150, height: 7, borderRadius: 4, margin: '32px 0 26px', background: `linear-gradient(90deg, ${theme.accent}, ${theme.accent2})`}} />
				{subtitle ? <div style={{fontSize: 34, fontWeight: 500, lineHeight: 1.3, color: theme.muted}}>{subtitle}</div> : null}
			</div>
		</AbsoluteFill>
	);
};
