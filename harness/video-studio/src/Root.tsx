import React from 'react';
import {Composition} from 'remotion';
import {Lesson} from './Lesson';
import {lessonSchema, thumbnailSchema, type Lesson as LessonProps} from './schema';
import {Thumbnail} from './Thumbnail';
import {FPS, HEIGHT, WIDTH, totalFrames} from './timing';
import explainer from '../scripts/mcp-architecture-explainer.json';

// Every scripts/*.json that validates also gets its own composition in the Studio
// (webpack's import.meta.webpackContext). Renders always go through "Lesson" with inputProps.
type Ctx = {keys(): string[]; (id: string): unknown};
const scriptContext: Ctx | null = (() => {
	try {
		return (import.meta as unknown as {webpackContext: (dir: string, opts: object) => Ctx}).webpackContext('../scripts', {
			recursive: false,
			regExp: /\.json$/,
		});
	} catch {
		return null;
	}
})();

const scripts: {id: string; props: LessonProps}[] = (scriptContext?.keys() ?? []).flatMap((key) => {
	const raw = scriptContext!(key) as {default?: unknown};
	const parsed = lessonSchema.safeParse(raw?.default ?? raw);
	if (!parsed.success) return [];
	const slug = key.replace(/^.*\//, '').replace(/\.json$/, '');
	return [{id: `script-${slug.replace(/[^a-zA-Z0-9-]/g, '-')}`, props: parsed.data}];
});

const lessonMetadata = ({props}: {props: LessonProps}) => ({durationInFrames: Math.max(1, totalFrames(props, FPS))});

export const Root: React.FC = () => (
	<>
		<Composition
			id="Lesson"
			component={Lesson}
			schema={lessonSchema}
			defaultProps={explainer as unknown as LessonProps}
			calculateMetadata={lessonMetadata}
			fps={FPS}
			width={WIDTH}
			height={HEIGHT}
			durationInFrames={300}
		/>
		{scripts.map((s) => (
			<Composition
				key={s.id}
				id={s.id}
				component={Lesson}
				schema={lessonSchema}
				defaultProps={s.props}
				calculateMetadata={lessonMetadata}
				fps={FPS}
				width={WIDTH}
				height={HEIGHT}
				durationInFrames={300}
			/>
		))}
		<Composition
			id="Thumbnail"
			component={Thumbnail}
			schema={thumbnailSchema}
			defaultProps={{title: 'Building AI Agents with MCP', subtitle: 'From LLM basics to production MCP servers', tag: 'New course'}}
			fps={FPS}
			width={1280}
			height={720}
			durationInFrames={1}
		/>
	</>
);
