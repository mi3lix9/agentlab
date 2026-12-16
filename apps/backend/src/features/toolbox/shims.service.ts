// Keeps a throttle shim linked for exactly the heavy tools installed, syncing again whenever a tool folder changes.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdir, symlink, unlink } from '@agentlab/platform/files/fs';
import { logger } from '@agentlab/platform/log';
import { Context, Effect, Layer, type Scope } from 'effect';
import { ToolboxFailed } from './errors.ts';
import { failed } from './utils/failed.ts';
import { defaults, heavyToolsOf, LINK, OWN, type Options } from './utils/shims.ts';

const log = logger('shim-sync');

export class ToolboxShimsService extends Context.Service<
  ToolboxShimsService,
  {
    // The tool names on the shim's TOOLS line.
    readonly heavyTools: Effect.Effect<Set<string>, ToolboxFailed>;
    // The links of exactly the installed `tools`; strays go.
    readonly sync: (tools: ReadonlySet<string>) => Effect.Effect<void, ToolboxFailed>;
    // Starts watching every tool folder (or its nearest existing parent) until the scope closes; the effect it
    // returns completes on the first change.
    readonly watching: Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
    // Keeps the links, for as long as it runs.
    readonly keep: Effect.Effect<never, ToolboxFailed>;
  }
>()('agentlab/toolbox/ToolboxShimsService') {
  static make(options?: Options) {
    return Effect.sync(() => {
      const o = options ?? defaults();

      const installed = (tool: string): boolean =>
        o.toolDirs.some((d) => {
          try {
            const stat = statSync(join(d, tool));
            return stat.isFile() && (stat.mode & 0o111) !== 0;
          } catch {
            return false;
          }
        });

      const isLink = (path: string): boolean => {
        try {
          return lstatSync(path).isSymbolicLink();
        } catch {
          return false;
        }
      };

      const exists = (path: string): boolean => {
        try {
          lstatSync(path);
          return true;
        } catch {
          return false;
        }
      };

      const nearestExisting = (path: string): string => {
        let p = path;
        while (!existsSync(p) || !statSync(p).isDirectory()) {
          const up = dirname(p);
          if (up === p) return p;
          p = up;
        }
        return p;
      };

      const heavyTools = Effect.gen(function* reading() {
        const script = yield* Effect.try({ try: () => readFileSync(o.shim, 'utf8'), catch: failed('shim sync') });
        const tools = heavyToolsOf(script);
        if (!tools) return yield* new ToolboxFailed({ step: 'shim sync', why: `${o.shim} has no TOOLS line` });
        return tools;
      });

      const sync = (tools: ReadonlySet<string>) =>
        Effect.gen(function* syncing() {
          for (const tool of tools) {
            const link = join(o.shims, tool);
            if (installed(tool)) {
              if (!isLink(link)) yield* symlink(LINK, link);
            } else if (exists(link)) {
              yield* unlink(link);
            }
          }
          const present = yield* Effect.try({ try: () => readdirSync(o.shims), catch: failed('shim sync') });
          for (const stray of present) {
            if (!tools.has(stray) && !OWN.has(stray)) yield* unlink(join(o.shims, stray));
          }
        }).pipe(Effect.mapError(failed('shim sync')));

      const watching = Effect.acquireRelease(
        Effect.sync(() => {
          const watchers: FSWatcher[] = [];
          let markChanged: () => void = () => undefined;
          const changed = new Promise<void>((resolve) => {
            markChanged = resolve;
          });
          for (const folder of new Set(o.toolDirs.map(nearestExisting))) {
            try {
              watchers.push(
                watch(folder, { persistent: true }, () => {
                  markChanged();
                }),
              );
            } catch {
              // unreadable: its tools are found on the next change elsewhere
            }
          }
          return { watchers, changed };
        }),
        ({ watchers }) =>
          Effect.sync(() => {
            for (const w of watchers) w.close();
          }),
      ).pipe(Effect.map(({ changed }) => Effect.promise(() => changed)));

      const keep = Effect.gen(function* keeping() {
        const tools = yield* heavyTools;
        yield* mkdir(o.shims, { recursive: true }).pipe(Effect.mapError(failed('shim sync')));
        log.info(`keeping shims for ${tools.size} heavy tools in ${o.shims}`);
        return yield* Effect.forever(
          Effect.scoped(
            Effect.gen(function* round() {
              const changed = yield* watching; // watching before the sync, so no change is missed
              yield* sync(tools);
              yield* changed;
            }),
          ).pipe(Effect.andThen(Effect.sleep(o.settleMs))),
        );
      });

      return { heavyTools, sync, watching, keep };
    });
  }

  static layer(options?: Options): Layer.Layer<ToolboxShimsService> {
    return Layer.effect(ToolboxShimsService, ToolboxShimsService.make(options));
  }
}
