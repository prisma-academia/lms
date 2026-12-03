// The lesson composition: background + scenes back to back + chrome + captions.
import {Audio} from '@remotion/media';
import React from 'react';
import {AbsoluteFill, Sequence} from 'remotion';
import {Background, Captions, Chrome, SceneShell} from './components/frame';
import {ClipScene, resolveSrc} from './scenes/ClipScene';
import {CodeScene, TerminalScene} from './scenes/CodeScenes';
import {BulletsScene, DiagramScene, RecapScene, SplitScene} from './scenes/ContentScenes';
import {CalloutScene, OutroScene, QuoteScene, TitleScene} from './scenes/TitleScenes';
import {SceneDurationProvider} from './scene-context';
import type {Lesson as LessonProps, Scene} from './schema';
import {ThemeProvider, resolveTheme} from './theme';
import {buildCues, layoutScenes} from './timing';
import './fonts';

export const SceneView: React.FC<{scene: Scene}> = ({scene}) => {
	switch (scene.type) {
		case 'title':
			return <TitleScene scene={scene} />;
		case 'bullets':
			return <BulletsScene scene={scene} />;
		case 'diagram':
			return <DiagramScene scene={scene} />;
		case 'code':
			return <CodeScene scene={scene} />;
		case 'terminal':
			return <TerminalScene scene={scene} />;
		case 'quote':
			return <QuoteScene scene={scene} />;
		case 'callout':
			return <CalloutScene scene={scene} />;
		case 'split':
			return <SplitScene scene={scene} />;
		case 'recap':
			return <RecapScene scene={scene} />;
		case 'clip':
			return <ClipScene scene={scene} />;
		case 'outro':
			return <OutroScene scene={scene} />;
	}
};

const NO_HEADER = new Set<Scene['type']>(['title', 'outro', 'clip']);

export const Lesson: React.FC<LessonProps> = (props) => {
	const theme = resolveTheme(props.theme);
	const slots = layoutScenes(props.scenes);
	const total = slots.reduce((s, x) => s + x.frames, 0);
	const cues = props.captions === false ? [] : buildCues(props.scenes);
	const label = [props.course, props.title].filter(Boolean).join('  ·  ');
	return (
		<ThemeProvider value={theme}>
			<AbsoluteFill style={{background: theme.background, fontFamily: theme.fontFamily, color: theme.text}}>
				<Background />
				{slots.map(({scene, index, from, frames}) => (
					<Sequence key={index} from={from} durationInFrames={frames} name={`${index + 1}. ${scene.type}`}>
						<SceneDurationProvider value={frames}>
							<SceneShell>
								<SceneView scene={scene} />
							</SceneShell>
						</SceneDurationProvider>
						<Chrome label={label} showHeader={!NO_HEADER.has(scene.type)} sceneNumber={index + 1} sceneCount={slots.length} offset={from} total={total} />
						{scene.audio ? <Audio src={resolveSrc(scene.audio)} /> : null}
					</Sequence>
				))}
				{props.audio ? <Audio src={resolveSrc(props.audio)} /> : null}
				{cues.length ? <Captions cues={cues} /> : null}
			</AbsoluteFill>
		</ThemeProvider>
	);
};
