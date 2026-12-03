// Boxes + arrows from a node/edge spec, revealed in sequence: nodes in array
// order, and each edge as soon as both of its endpoints are on screen.
import React from 'react';
import {interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {clamp, enter, pop, progress} from '../lib/anim';
import type {DiagramSpec} from '../schema';
import {alpha, toneColor, useTheme} from '../theme';

type Pt = {x: number; y: number};
type Box = {id: string; cx: number; cy: number; w: number; h: number};

const NODE_H = 104;
const NODE_H_SUB = 136;

export const nodeWidth = (label: string, sub?: string, scale = 1) =>
	Math.round(Math.min(560, Math.max(250, Math.max(label.length * 20, (sub?.length ?? 0) * 13.5) + 84)) * scale);

/** Order in which diagram items appear. */
export const diagramSchedule = (spec: DiagramSpec) => {
	const items: ({kind: 'node'; i: number} | {kind: 'edge'; i: number})[] = [];
	const shown = new Set<string>();
	const done = new Set<number>();
	spec.nodes.forEach((n, i) => {
		items.push({kind: 'node', i});
		shown.add(n.id);
		spec.edges.forEach((e, ei) => {
			if (!done.has(ei) && shown.has(e.from) && shown.has(e.to)) {
				done.add(ei);
				items.push({kind: 'edge', i: ei});
			}
		});
	});
	return items;
};

const rectExit = (b: Box, toward: Pt, pad = 10): Pt => {
	const dx = toward.x - b.cx;
	const dy = toward.y - b.cy;
	if (dx === 0 && dy === 0) return {x: b.cx, y: b.cy};
	const hw = b.w / 2 + pad;
	const hh = b.h / 2 + pad;
	const t = Math.min(dx === 0 ? Infinity : hw / Math.abs(dx), dy === 0 ? Infinity : hh / Math.abs(dy));
	return {x: b.cx + dx * t, y: b.cy + dy * t};
};

const quad = (a: Pt, c: Pt, b: Pt, t: number): Pt => ({
	x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
	y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
});

export const Diagram: React.FC<{
	spec: DiagramSpec;
	width: number;
	height: number;
	/** Frame at which the first item appears. */
	start: number;
	/** Frames between items. */
	step: number;
	scale?: number;
}> = ({spec, width, height, start, step, scale = 1}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const theme = useTheme();
	const nodeH = (sub?: string) => (sub ? NODE_H_SUB : NODE_H) * scale;

	// Resolve positions (auto row layout when x/y are missing).
	const n = spec.nodes.length;
	const boxes = new Map<string, Box>();
	spec.nodes.forEach((node, i) => {
		const w = (node.w ?? nodeWidth(node.label, node.sub)) * scale;
		const h = nodeH(node.sub);
		const xPct = node.x ?? ((i + 0.5) / n) * 100;
		const yPct = node.y ?? 50;
		const cx = Math.min(width - w / 2, Math.max(w / 2, (xPct / 100) * width));
		const cy = Math.min(height - h / 2, Math.max(h / 2, (yPct / 100) * height));
		boxes.set(node.id, {id: node.id, cx, cy, w, h});
	});

	const schedule = diagramSchedule(spec);
	const appearAt = (kind: 'node' | 'edge', i: number) => {
		const k = schedule.findIndex((s) => s.kind === kind && s.i === i);
		return start + Math.max(0, k) * step;
	};

	const edges = spec.edges.map((e, i) => {
		const a = boxes.get(e.from);
		const b = boxes.get(e.to);
		if (!a || !b) return null;
		const ca = {x: a.cx, y: a.cy};
		const cb = {x: b.cx, y: b.cy};
		const curve = e.curve ?? 0;
		const len0 = Math.hypot(cb.x - ca.x, cb.y - ca.y) || 1;
		// Control point: midpoint pushed along the normal.
		const mid = {x: (ca.x + cb.x) / 2, y: (ca.y + cb.y) / 2};
		const nx = -(cb.y - ca.y) / len0;
		const ny = (cb.x - ca.x) / len0;
		const ctrl = {x: mid.x + nx * curve * len0 * 0.5, y: mid.y + ny * curve * len0 * 0.5};
		const p0 = rectExit(a, curve ? ctrl : cb);
		const p1 = rectExit(b, curve ? ctrl : ca);
		const samples = Array.from({length: 33}, (_, k) => quad(p0, ctrl, p1, k / 32));
		let length = 0;
		for (let k = 1; k < samples.length; k++) length += Math.hypot(samples[k].x - samples[k - 1].x, samples[k].y - samples[k - 1].y);
		const t0 = appearAt('edge', i);
		const draw = progress(frame, t0, Math.round(step * 0.9) + 6);
		const color = toneColor(theme, e.tone, 'muted');
		return {e, i, p0, p1, ctrl, samples, length, t0, draw, color, labelPt: quad(p0, ctrl, p1, 0.5)};
	});

	return (
		<div style={{position: 'relative', width, height}}>
			<svg width={width} height={height} style={{position: 'absolute', inset: 0, overflow: 'visible'}}>
				<defs>
					{edges.map((ed) =>
						ed ? (
							<React.Fragment key={ed.i}>
								<marker id={`ah-${ed.i}`} viewBox="0 0 12 12" refX="10" refY="6" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
									<path d="M1,1 L11,6 L1,11 Z" fill={ed.color} />
								</marker>
							</React.Fragment>
						) : null,
					)}
				</defs>
				{edges.map((ed) => {
					if (!ed || ed.draw <= 0) return null;
					const d = `M ${ed.p0.x} ${ed.p0.y} Q ${ed.ctrl.x} ${ed.ctrl.y} ${ed.p1.x} ${ed.p1.y}`;
					const showHeads = ed.draw > 0.98;
					return (
						<g key={ed.i}>
							<path
								d={d}
								fill="none"
								stroke={ed.color}
								strokeWidth={4 * scale}
								strokeLinecap="round"
								strokeDasharray={ed.e.dashed ? `${14 * scale} ${12 * scale}` : `${ed.length} ${ed.length}`}
								strokeDashoffset={ed.e.dashed ? 0 : ed.length * (1 - ed.draw)}
								opacity={ed.e.dashed ? ed.draw : 1}
								markerEnd={showHeads ? `url(#ah-${ed.i})` : undefined}
								markerStart={showHeads && ed.e.bidirectional ? `url(#ah-${ed.i})` : undefined}
							/>
						</g>
					);
				})}
				{/* Message dots travelling along "flow" edges. */}
				{edges.map((ed) => {
					if (!ed || !ed.e.flow || ed.draw < 1) return null;
					const period = 54;
					const local = frame - (ed.t0 + step);
					if (local < 0) return null;
					let t = (local % period) / period;
					if (ed.e.bidirectional && Math.floor(local / period) % 2 === 1) t = 1 - t;
					const idx = t * 32;
					const k = Math.min(31, Math.floor(idx));
					const f = idx - k;
					const pt = {
						x: ed.samples[k].x + (ed.samples[k + 1].x - ed.samples[k].x) * f,
						y: ed.samples[k].y + (ed.samples[k + 1].y - ed.samples[k].y) * f,
					};
					const fade = interpolate(t, [0, 0.1, 0.9, 1], [0, 1, 1, 0], clamp);
					const c = toneColor(theme, ed.e.tone, 'accent2');
					return (
						<g key={`dot-${ed.i}`} opacity={fade}>
							<circle cx={pt.x} cy={pt.y} r={16 * scale} fill={alpha(c, 0.25)} />
							<circle cx={pt.x} cy={pt.y} r={8 * scale} fill={c} />
						</g>
					);
				})}
			</svg>

			{edges.map((ed) => {
				if (!ed || !ed.e.label) return null;
				const p = progress(frame, ed.t0 + step * 0.5, 10);
				if (p <= 0) return null;
				return (
					<div
						key={`lbl-${ed.i}`}
						style={{
							position: 'absolute',
							left: ed.labelPt.x,
							top: ed.labelPt.y,
							transform: `translate(-50%, -50%) scale(${0.9 + 0.1 * p})`,
							opacity: p,
							padding: `${6 * scale}px ${16 * scale}px`,
							borderRadius: 999,
							background: theme.background,
							border: `1.5px solid ${alpha(ed.color, 0.55)}`,
							color: theme.text,
							fontFamily: theme.monoFamily,
							fontSize: 22 * scale,
							fontWeight: 500,
							whiteSpace: 'nowrap',
						}}
					>
						{ed.e.label}
					</div>
				);
			})}

			{spec.nodes.map((node, i) => {
				const b = boxes.get(node.id)!;
				const t0 = appearAt('node', i);
				const p = pop(frame, fps, t0);
				const glow = enter(frame, fps, t0 + 4, 30);
				const color = toneColor(theme, node.tone, 'accent');
				if (frame < t0) return null;
				return (
					<div
						key={node.id}
						style={{
							position: 'absolute',
							left: b.cx - b.w / 2,
							top: b.cy - b.h / 2,
							width: b.w,
							height: b.h,
							borderRadius: 20 * scale,
							background: `linear-gradient(180deg, ${alpha(color, 0.16)}, ${alpha(color, 0.06)}), ${theme.surface}`,
							border: `2.5px solid ${alpha(color, 0.85)}`,
							boxShadow: `0 14px 30px ${alpha('#000000', 0.4)}, 0 0 ${24 * glow}px ${alpha(color, 0.25)}`,
							display: 'flex',
							flexDirection: 'column',
							alignItems: 'center',
							justifyContent: 'center',
							gap: 4 * scale,
							opacity: Math.min(1, p * 1.4),
							transform: `scale(${0.6 + 0.4 * p})`,
							textAlign: 'center',
							padding: `0 ${18 * scale}px`,
						}}
					>
						<div style={{fontSize: 34 * scale, fontWeight: 700, color: theme.text, lineHeight: 1.15}}>{node.label}</div>
						{node.sub ? (
							<div style={{fontSize: 23 * scale, fontWeight: 500, color: theme.muted, lineHeight: 1.2}}>{node.sub}</div>
						) : null}
					</div>
				);
			})}
		</div>
	);
};
