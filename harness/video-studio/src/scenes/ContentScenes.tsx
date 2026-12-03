// bullets, diagram, split and recap scenes.
import React from 'react';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
import {useSceneConfig} from '../scene-context';
import {Diagram, diagramSchedule} from '../components/Diagram';
import {CONTENT_WIDTH, LAYOUT, SceneHeading, contentTopFor} from '../components/ui';
import {enter, pop, progress, rise, slideIn, stagger} from '../lib/anim';
import type {DiagramSpec, SceneOf} from '../schema';
import {alpha, useTheme} from '../theme';

export const BulletsScene: React.FC<{scene: SceneOf<'bullets'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const theme = useTheme();
	const top = contentTopFor(scene.kicker, scene.heading);
	const n = scene.points.length;
	const times = stagger(n, 16, durationInFrames * 0.55, fps * 2.2);
	const size = n <= 3 ? 50 : n <= 5 ? 44 : 38;
	const gap = n <= 3 ? 40 : n <= 5 ? 30 : 20;
	const twoCol = n >= 7;
	return (
		<AbsoluteFill>
			<SceneHeading kicker={scene.kicker} text={scene.heading} />
			<div
				style={{
					position: 'absolute',
					left: LAYOUT.padX,
					right: LAYOUT.padX,
					top,
					bottom: 1080 - LAYOUT.contentBottom,
					display: 'grid',
					gridTemplateColumns: twoCol ? '1fr 1fr' : '1fr',
					columnGap: 60,
					rowGap: gap,
					alignContent: 'center',
				}}
			>
				{scene.points.map((pt, i) => {
					const text = typeof pt === 'string' ? pt : pt.text;
					const sub = typeof pt === 'string' ? undefined : pt.sub;
					const p = enter(frame, fps, times[i], 20);
					const mark = pop(frame, fps, times[i] + 2);
					const isLatest = frame >= times[i] && (i === n - 1 || frame < times[i + 1]);
					const color = [theme.accent, theme.accent2, theme.accent3][i % 3];
					return (
						<div key={i} style={{...slideIn(p, 50), display: 'flex', alignItems: 'flex-start', gap: 30}}>
							<div
								style={{
									flexShrink: 0,
									width: scene.numbered ? size * 1.3 : size * 0.5,
									height: scene.numbered ? size * 1.3 : size * 0.5,
									marginTop: scene.numbered ? -size * 0.08 : size * 0.38,
									borderRadius: scene.numbered ? 16 : 999,
									background: scene.numbered ? alpha(color, 0.16) : color,
									border: scene.numbered ? `2.5px solid ${color}` : 'none',
									color,
									fontSize: size * 0.62,
									fontWeight: 800,
									display: 'flex',
									alignItems: 'center',
									justifyContent: 'center',
									transform: `scale(${mark})`,
									boxShadow: isLatest ? `0 0 28px ${alpha(color, 0.55)}` : 'none',
								}}
							>
								{scene.numbered ? i + 1 : null}
							</div>
							<div>
								<div style={{fontSize: size, fontWeight: 650, color: theme.text, lineHeight: 1.22, letterSpacing: '-0.01em'}}>{text}</div>
								{sub ? <div style={{fontSize: size * 0.66, color: theme.muted, lineHeight: 1.35, marginTop: 8}}>{sub}</div> : null}
							</div>
						</div>
					);
				})}
			</div>
		</AbsoluteFill>
	);
};

/** Frames between diagram items so the whole diagram is built in ~55% of the scene. */
const diagramStep = (spec: DiagramSpec, durationInFrames: number, fps: number) => {
	const items = diagramSchedule(spec).length;
	return Math.round(Math.max(8, Math.min(fps * 1.4, (durationInFrames * 0.55) / Math.max(1, items))));
};

export const DiagramScene: React.FC<{scene: SceneOf<'diagram'>}> = ({scene}) => {
	const {fps, durationInFrames} = useSceneConfig();
	const top = contentTopFor(scene.kicker, scene.heading);
	const height = LAYOUT.contentBottom - top - 10;
	return (
		<AbsoluteFill>
			<SceneHeading kicker={scene.kicker} text={scene.heading} />
			<div style={{position: 'absolute', left: LAYOUT.padX, top}}>
				<Diagram spec={scene} width={CONTENT_WIDTH} height={height} start={12} step={diagramStep(scene, durationInFrames, fps)} />
			</div>
		</AbsoluteFill>
	);
};

export const SplitScene: React.FC<{scene: SceneOf<'split'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const theme = useTheme();
	const top = contentTopFor(scene.kicker, scene.heading);
	const textW = 700;
	const gap = 80;
	const diagW = CONTENT_WIDTH - textW - gap;
	const height = LAYOUT.contentBottom - top - 10;
	const diagramLeft = scene.diagramSide === 'left';
	const points = scene.points ?? [];
	const times = stagger(points.length, 24, durationInFrames * 0.5, fps * 2);
	const pt = enter(frame, fps, 10);
	return (
		<AbsoluteFill>
			<SceneHeading kicker={scene.kicker} text={scene.heading} />
			<div
				style={{
					position: 'absolute',
					top,
					left: LAYOUT.padX,
					right: LAYOUT.padX,
					height,
					display: 'flex',
					flexDirection: diagramLeft ? 'row-reverse' : 'row',
					gap,
				}}
			>
				<div style={{width: textW, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 28}}>
					{scene.text ? <div style={{...rise(pt, 24), fontSize: 40, lineHeight: 1.4, color: theme.text}}>{scene.text}</div> : null}
					{points.map((p, i) => {
						const pr = enter(frame, fps, times[i]);
						return (
							<div key={i} style={{...slideIn(pr, 40), display: 'flex', gap: 20, alignItems: 'flex-start', fontSize: 36, lineHeight: 1.3, color: theme.text}}>
								<span style={{flexShrink: 0, marginTop: 14, width: 16, height: 16, borderRadius: 8, background: theme.accent2}} />
								<span>{p}</span>
							</div>
						);
					})}
				</div>
				<div style={{width: diagW, height, position: 'relative'}}>
					<Diagram spec={scene.diagram} width={diagW} height={height} start={18} step={diagramStep(scene.diagram, durationInFrames, fps)} />
				</div>
			</div>
		</AbsoluteFill>
	);
};

export const RecapScene: React.FC<{scene: SceneOf<'recap'>}> = ({scene}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const theme = useTheme();
	const heading = scene.heading ?? 'Recap';
	const top = contentTopFor('Recap', heading);
	const n = scene.items.length;
	const times = stagger(n, 16, durationInFrames * 0.6, fps * 2);
	const twoCol = n > 5;
	const size = twoCol ? 34 : n > 3 ? 38 : 46;
	return (
		<AbsoluteFill>
			<SceneHeading kicker="Recap" text={heading} />
			<div
				style={{
					position: 'absolute',
					left: LAYOUT.padX,
					right: LAYOUT.padX,
					top,
					bottom: 1080 - LAYOUT.contentBottom,
					display: 'grid',
					gridTemplateColumns: twoCol ? '1fr 1fr' : '1fr',
					gap: twoCol ? '22px 48px' : n > 3 ? 18 : 28,
					alignContent: 'center',
				}}
			>
				{scene.items.map((item, i) => {
					const p = enter(frame, fps, times[i]);
					const box = pop(frame, fps, times[i] + 4);
					const tick = progress(frame, times[i] + 10, 14);
					return (
						<div
							key={i}
							style={{
								...rise(p, 24),
								display: 'flex',
								alignItems: 'center',
								gap: 28,
								padding: n > 3 ? '14px 28px' : '20px 30px',
								borderRadius: 20,
								background: alpha(theme.surface, 0.85),
								border: `1.5px solid ${tick > 0.99 ? alpha(theme.success, 0.45) : theme.surfaceBorder}`,
							}}
						>
							<svg width={48} height={48} viewBox="0 0 56 56" style={{flexShrink: 0, transform: `scale(${box})`}}>
								<rect x={3} y={3} width={50} height={50} rx={14} fill={alpha(theme.success, 0.15 * tick)} stroke={tick > 0 ? theme.success : theme.muted} strokeWidth={4} />
								<path
									d="M15 29 L24 38 L41 19"
									fill="none"
									stroke={theme.success}
									strokeWidth={6}
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeDasharray={42}
									strokeDashoffset={42 * (1 - tick)}
								/>
							</svg>
							<div style={{fontSize: size, fontWeight: 600, color: theme.text, lineHeight: 1.25}}>{item}</div>
						</div>
					);
				})}
			</div>
		</AbsoluteFill>
	);
};
