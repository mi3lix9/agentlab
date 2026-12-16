// The agent's own CLIs, each moved to its newest release that has been out for the grace period
// (@agentlab/platform/releases): installed through tools.sh, then checked (it runs and reports that version).
// A failed check puts the version before back and holds the new one until a newer release is out. What runs and what
// is held is written to ~/.config/agent/tools.json, which the hub reads through the agent's summary.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import { logger } from '@agentlab/platform/log';
import { FEEDS, pick, tail, type Feeds, type Hold } from '@agentlab/platform/releases';
import { Context, Effect, Layer } from 'effect';
import { ToolboxFailed } from './errors.ts';
import { ToolboxExecService } from './exec.service.ts';
import { BUN_GLOBAL, shell, State, STATE, TOOLS, version, type Outcome, type Tool } from './utils/tools.ts';
import { failed } from './utils/failed.ts';

const log = logger('tools');

export class ToolboxToolsService extends Context.Service<
  ToolboxToolsService,
  {
    // the state file's content; a missing or broken one is a fresh state
    readonly readState: (path?: string) => Effect.Effect<State>;
    // the version a command reports, '' when it does not run
    readonly reported: (cmd: string) => Effect.Effect<string, ToolboxFailed>;
    // One tool to its newest aged release; a failed check rolls it back and holds that release.
    readonly updateTool: (
      feeds: Feeds,
      tool: Tool,
      state: State,
      now?: number,
    ) => Effect.Effect<Outcome, ToolboxFailed>;
    // A T3 server that did not come back after its restart onto `bad`: `previous` installed again, `bad` held.
    readonly holdT3: (bad: string, previous: string, path?: string) => Effect.Effect<void, ToolboxFailed>;
    // Every tool, one after another; a feed that can't be read leaves that tool as it is this round.
    readonly updateAll: (
      feeds?: Feeds,
      tools?: readonly Tool[],
      path?: string,
    ) => Effect.Effect<Record<string, Outcome>, ToolboxFailed>;
  }
>()('agentlab/toolbox/ToolboxToolsService', {
  make: Effect.gen(function* make() {
    const exec = yield* ToolboxExecService;

    const readState = (path = STATE): Effect.Effect<State> =>
      Effect.sync(() => {
        try {
          return readJson(path, State) ?? State.parse({});
        } catch {
          return State.parse({});
        }
      });

    const reported = (cmd: string) =>
      Effect.map(exec.run(['bash', '-lc', `${cmd} --version 2>/dev/null | head -1`]), (p) =>
        p.code === 0 ? version(p.stdout) : '',
      );

    const installed = (tool: Tool): Effect.Effect<string, ToolboxFailed> => {
      const probe = tool.installed;
      if ('command' in probe) return reported(probe.command);
      return Effect.sync(() => {
        try {
          const meta = JSON.parse(readFileSync(join(BUN_GLOBAL, probe.bunPackage, 'package.json'), 'utf8')) as {
            version?: string;
          };
          return meta.version ?? '';
        } catch {
          return '';
        }
      });
    };

    // '' when the tool now runs as `want`; else what is wrong.
    const verify = (tool: Tool, want: string) =>
      Effect.gen(function* verifying() {
        const got = yield* installed(tool);
        if (got !== want) return `installed ${got || 'nothing'} instead of ${want}`;
        if (tool.versionCmd) {
          const said = yield* reported(tool.versionCmd);
          if (said !== want) return `\`${tool.versionCmd} --version\` says ${said || 'nothing (it does not run)'}`;
        }
        return '';
      });

    const save = (state: State, path: string) =>
      Effect.gen(function* saving() {
        if (!existsSync(dirname(path))) yield* mkdir(dirname(path), { recursive: true });
        yield* writeJsonAtomicEffect(path, state);
      }).pipe(Effect.mapError(failed('tools state')));

    const updateTool = (feeds: Feeds, tool: Tool, state: State, now = Date.now()) =>
      Effect.gen(function* updating() {
        const have = yield* installed(tool);
        const published = yield* Effect.tryPromise({
          try: () => tool.feed(feeds),
          catch: (error) => new ToolboxFailed({ step: 'feed', why: String(error) }),
        });
        const next = pick(published, have || '0.0.0', now, tool.graceMs);
        if (have) state.versions[tool.key] = have;
        if (!next) return 'current' satisfies Outcome;
        if (state.held[tool.key]?.version === next.version) return 'held' satisfies Outcome;
        log.info(`${tool.label} ${have || '(missing)'} -> ${next.version}`);
        const ran = yield* exec.run(shell(tool.install(next)));
        const why = ran.code === 0 ? yield* verify(tool, next.version) : `the install exited ${ran.code}`;
        if (!why) {
          state.versions[tool.key] = next.version;
          delete state.held[tool.key];
          return 'updated' satisfies Outcome;
        }
        log.warn(`${tool.label} ${next.version} failed its check (${why}); back to ${have || 'nothing'}`);
        if (have) yield* exec.run(shell(tool.install({ version: have })));
        const hold: Hold & { label: string } = {
          version: next.version,
          check: 'version',
          log: tail(`${why}\n${ran.stdout}`),
          at: now,
          label: tool.label,
          ...(have ? { previous: have } : {}),
        };
        state.held[tool.key] = hold;
        return 'held' satisfies Outcome;
      });

    const holdT3 = (bad: string, previous: string, path = STATE) =>
      Effect.gen(function* holding() {
        yield* exec.run(shell(`install_t3 ${previous}`));
        const state = yield* readState(path);
        state.held['t3'] = {
          version: bad,
          previous,
          check: 'server',
          log: `T3 ${bad} did not answer on its port after the restart`,
          at: Date.now(),
          label: 'T3 Code',
        };
        state.versions['t3'] = previous;
        yield* save(state, path);
      });

    const updateAll = (feeds: Feeds = FEEDS, tools: readonly Tool[] = TOOLS, path = STATE) =>
      Effect.gen(function* updatingAll() {
        const state = yield* readState(path);
        const out: Record<string, Outcome> = {};
        yield* exec.run(shell('tidy_tools'));
        for (const tool of tools) {
          out[tool.key] = yield* updateTool(feeds, tool, state).pipe(
            Effect.catchTag('ToolboxFailed', (error) =>
              Effect.sync((): Outcome => {
                log.warn(`${tool.label}: ${error.why}`);
                return 'failed';
              }),
            ),
          );
        }
        state.at = Date.now();
        yield* save(state, path);
        return out;
      });

    return { readState, reported, updateTool, holdT3, updateAll };
  }),
}) {
  static readonly layer: Layer.Layer<ToolboxToolsService, never, ToolboxExecService> = Layer.effect(this, this.make);
}
