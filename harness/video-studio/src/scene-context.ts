import {createContext, useContext} from 'react';
import {useVideoConfig} from 'remotion';

// useVideoConfig().durationInFrames is the whole lesson, even inside a <Sequence>.
// Scenes need their own length for staggering and exit fades, so the Lesson provides it.
const SceneDuration = createContext<number | null>(null);
export const SceneDurationProvider = SceneDuration.Provider;

export const useSceneConfig = () => {
	const config = useVideoConfig();
	const scene = useContext(SceneDuration);
	return {...config, durationInFrames: scene ?? config.durationInFrames};
};
