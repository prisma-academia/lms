// Fonts are fetched from Google Fonts at render time; loadFont() blocks the
// render (delayRender) until they are ready, so text never pops in.
import {loadFont as loadInter} from '@remotion/google-fonts/Inter';
import {loadFont as loadMono} from '@remotion/google-fonts/JetBrainsMono';

loadInter('normal', {weights: ['400', '500', '600', '700', '800'], subsets: ['latin']});
loadMono('normal', {weights: ['400', '500', '700'], subsets: ['latin']});
