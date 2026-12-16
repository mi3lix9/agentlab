// The hub's read of the compose files agentctl rendered: the stacks there are, and one's text.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { composeFile, type Stack } from './utils/rendered.ts';

interface Rendered {
  readonly list: Effect.Effect<Stack[]>; // every stack with a compose file, by name; a folder without one is no stack
  readonly compose: (sid: string) => Effect.Effect<string>;
}

export class StacksRenderedService extends Context.Service<StacksRenderedService, Rendered>()(
  'agentlab/stacks/StacksRenderedService',
) {
  static make(rendered: string): Rendered {
    return {
      list: Effect.sync(() => {
        let names: string[];
        try {
          names = readdirSync(join(rendered, 'compose')).sort();
        } catch {
          return [];
        }
        const out: Stack[] = [];
        for (const id of names) {
          try {
            const st = statSync(composeFile(rendered, id));
            if (st.isFile()) out.push({ id, modified: Math.round(st.mtimeMs) });
          } catch {
            // a folder without a compose file
          }
        }
        return out;
      }),
      compose: (sid) => Effect.sync(() => readFileSync(composeFile(rendered, sid), 'utf8')),
    };
  }

  static layer(rendered: string): Layer.Layer<StacksRenderedService> {
    return Layer.succeed(StacksRenderedService, StacksRenderedService.of(StacksRenderedService.make(rendered)));
  }
}
