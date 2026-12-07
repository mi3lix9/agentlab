import { defaults, run } from '../expose.ts';

process.exit(await run(defaults(), process.argv.slice(2)));
