// Entry point: the grader runs `node main.ts`. The strategy lives in
// strategy.ts and talks to the replay through the vendored make.fun
// SDK shim, byte for byte as the kit ships it.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createBot(DEFAULT_PARAMS));
