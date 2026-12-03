// clip scene: embeds an existing MP4/WebM (e.g. a screen recording) with an optional lower-third.
import {Video} from '@remotion/media';
import React from 'react';
import {AbsoluteFill, interpolate, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {useSceneConfig} from '../scene-context';
import {WindowFrame} from '../components/ui';
import {clamp, enter} from '../lib/anim';
import type {SceneOf} from '../schema';
import {alpha, useTheme} from '../theme';

export const resolveSrc = (src: string) => (/^(https?:|data:|blob:)/.test(src) ? src : staticFile(src.replace(/^\/+/, '')));

const LowerThird: React.FC<{title: string; subtitle?: string; left: number; bottom: number}> = ({title, subtitle, left, bottom}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useSceneConfig();
	const theme = useTheme();
	const pin = enter(frame, fps, 15, 24);
	const out = interpolate(frame, [durationInFrames - 30, durationInFrames - 12], [1, 0], clamp);
	const p = Math.min(pin, out);
	return (
		<div style={{position: 'absolute', left, bottom, display: 'flex', alignItems: 'stretch', opacity: p, transform: `translateX(${(1 - p) * -60}px)`}}>
			<div style={{width: 10, background: `linear-gradient(${theme.accent}, ${theme.accent2})`, borderRadius: '6px 0 0 6px'}} />
			<div style={{padding: '18px 30px', background: alpha('#05070F', 0.88), borderRadius: '0 14px 14px 0'}}>
				<div style={{fontSize: 40, fontWeight: 800, color: theme.text, letterSpacing: '-0.01em'}}>{title}</div>
				{subtitle ? <div style={{fontSize: 27, color: theme.muted, marginTop: 4}}>{subtitle}</div> : null}
			</div>
		</div>
	);
};

export const ClipScene: React.FC<{scene: SceneOf<'clip'>}> = ({scene}) => {
	const {fps} = useVideoConfig();
	const framed = scene.framed ?? true;
	const volume = scene.volume ?? 0;
	const video = (
		<Video
			src={resolveSrc(scene.src)}
			trimBefore={scene.startSec ? Math.round(scene.startSec * fps) : undefined}
			playbackRate={scene.playbackRate ?? 1}
			muted={volume === 0}
			volume={volume}
			objectFit={scene.fit ?? (framed ? 'cover' : 'contain')}
			style={{width: '100%', height: '100%'}}
		/>
	);
	if (!framed) {
		return (
			<AbsoluteFill style={{background: '#000'}}>
				{video}
				{scene.lowerThird ? <LowerThird {...scene.lowerThird} left={80} bottom={220} /> : null}
			</AbsoluteFill>
		);
	}
	// 1408x792 (16:9) video + 40px title bar, centred above the caption band.
	const w = 1408;
	const bar = 40;
	const h = 792 + bar;
	const left = (1920 - w) / 2;
	const top = 58;
	return (
		<AbsoluteFill>
			<div style={{position: 'absolute', left, top}}>
				<WindowFrame title={scene.windowTitle} width={w} height={h} barHeight={bar} background="#000">
					{video}
				</WindowFrame>
			</div>
			{scene.lowerThird ? <LowerThird {...scene.lowerThird} left={left - 40} bottom={1080 - top - h + 60} /> : null}
		</AbsoluteFill>
	);
};
