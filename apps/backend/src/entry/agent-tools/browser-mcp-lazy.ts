import { Effect } from 'effect';
import { ToolboxLayer, ToolboxService } from '@/features/toolbox/index.ts';

const toolbox = Effect.flatMap(Effect.service(ToolboxService), (t) => t.browser);
await Effect.runPromise(toolbox.pipe(Effect.provide(ToolboxLayer)));
process.exit(0);
