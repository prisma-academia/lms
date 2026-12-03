import type {CSSProperties} from 'react';
import {Easing, interpolate, spring} from 'remotion';

export const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;

/** 0 -> 1 smooth spring (no overshoot) starting at `delay` frames. */
export const enter = (frame: number, fps: number, delay = 0, durationInFrames = 22) =>
	spring({frame: frame - delay, fps, durationInFrames, config: {damping: 200}});

/** 0 -> 1 with a gentle overshoot, for pops. */
export const pop = (frame: number, fps: number, delay = 0) =>
	spring({frame: frame - delay, fps, config: {damping: 14, stiffness: 160, mass: 0.7}});

/** Linear-in-time progress with ease-out, clamped. */
export const progress = (frame: number, start: number, length: number, easing = Easing.out(Easing.cubic)) =>
	length <= 0 ? (frame >= start ? 1 : 0) : interpolate(frame, [start, start + length], [0, 1], {...clamp, easing});

/** Fade + rise style for a 0..1 progress value. */
export const rise = (p: number, distance = 36): CSSProperties => ({
	opacity: p,
	transform: `translateY(${(1 - p) * distance}px)`,
});

/** Fade + slide in from the left. */
export const slideIn = (p: number, distance = 48): CSSProperties => ({
	opacity: p,
	transform: `translateX(${(1 - p) * -distance}px)`,
});

/** Evenly spread `count` reveal times over a window, capped per item. Returns frame offsets. */
export const stagger = (count: number, startFrame: number, windowFrames: number, maxStep: number, minStep = 6) => {
	if (count <= 1) return [startFrame];
	const step = Math.max(minStep, Math.min(maxStep, windowFrames / (count - 1)));
	return Array.from({length: count}, (_, i) => Math.round(startFrame + i * step));
};
