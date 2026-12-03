// Config for the Remotion CLI (`npm run studio`). The render CLI in cli/ uses
// @remotion/renderer directly and sets the same options there.
import {Config} from '@remotion/cli/config';

Config.setVideoImageFormat('jpeg');
Config.setOverwriteOutput(true);
Config.setCodec('h264');
