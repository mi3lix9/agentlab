import { Effect } from 'effect';
import { ToolboxLayer, ToolboxService } from '@/features/toolbox/index.ts';

const toolbox = Effect.flatMap(Effect.service(ToolboxService), (t) => t.dockerProxy);
await Effect.runPromise(toolbox.pipe(Effect.provide(ToolboxLayer)));
