import {createContext, useContext} from 'react';
import type {ThemeOverride} from './schema';

export type Theme = Required<ThemeOverride>;

export const defaultTheme: Theme = {
	background: '#080C1C',
	backgroundAlt: '#121A3A',
	surface: '#121935',
	surfaceBorder: 'rgba(160, 176, 255, 0.20)',
	text: '#F4F6FF',
	muted: '#A7B0CF',
	accent: '#7C9CFF',
	accent2: '#2EE6C5',
	accent3: '#FFB547',
	success: '#3DDC97',
	warning: '#FFB547',
	danger: '#FF6B81',
	codeBg: '#070B18',
	fontFamily: '"Inter", "Segoe UI", system-ui, sans-serif',
	monoFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
};

export const resolveTheme = (override?: ThemeOverride): Theme => ({...defaultTheme, ...(override ?? {})});

const ThemeContext = createContext<Theme>(defaultTheme);
export const ThemeProvider = ThemeContext.Provider;
export const useTheme = () => useContext(ThemeContext);

const TONE_KEYS = ['accent', 'accent2', 'accent3', 'success', 'warning', 'danger', 'muted', 'text'] as const;

/** Map a tone name ("accent2", "warning") to a theme colour; pass through raw CSS colours. */
export const toneColor = (theme: Theme, tone: string | undefined, fallback: keyof Theme = 'accent'): string => {
	if (!tone) return theme[fallback];
	if ((TONE_KEYS as readonly string[]).includes(tone)) return theme[tone as (typeof TONE_KEYS)[number]];
	return tone;
};

/** Hex (#rgb/#rrggbb) to rgba() with alpha; other colour formats are returned unchanged. */
export const alpha = (color: string, a: number): string => {
	const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
	if (!m) return color;
	let hex = m[1];
	if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
	const n = parseInt(hex, 16);
	return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};
