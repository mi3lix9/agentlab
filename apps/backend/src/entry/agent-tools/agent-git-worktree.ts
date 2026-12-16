import { Effect } from 'effect';
import { ToolboxLayer, ToolboxService } from '@/features/toolbox/index.ts';

const argv = process.argv.slice(2);
const toolbox = Effect.flatMap(Effect.service(ToolboxService), (t) => t.worktree(argv));
process.exit(await Effect.runPromise(toolbox.pipe(Effect.provide(ToolboxLayer))));
