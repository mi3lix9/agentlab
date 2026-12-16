// Keeps T3, Claude Code, Codex and the other CLIs current: every AGENTLAB_UPDATE_HOURS each moves to its newest
// release past the grace period, checked and rolled back on failure (tools.service.ts); T3 (and the account pool)
// restart onto a newer installed version only while no chat is running, and a T3 that doesn't answer after it goes
// back. Run as the agent-worker's `tools-update` job.
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readJson, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir, rm } from '@agentlab/platform/files/fs';
import { logger } from '@agentlab/platform/log';
import { FEEDS, type Feeds } from '@agentlab/platform/releases';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { ToolboxFailed } from './errors.ts';
import { ToolboxExecService } from './exec.service.ts';
import { ToolboxT3Client } from './t3.client.ts';
import { ToolboxToolsService } from './tools.service.ts';
import { SUPERVISOR } from './utils/exec.ts';
import { failed } from './utils/failed.ts';
import { STATE, TOOLS, version, type Tool } from './utils/tools.ts';
import {
  dueAt,
  POOL_VERSION,
  runningT3,
  STAMP,
  Waiting,
  WAITING,
  type Aligned,
  type Settings,
} from './utils/updater.ts';

const log = logger('updater');

export interface UpdaterOptions {
  pollMs?: number; // how often a restarted T3 is asked whether it answers (twelve times)
}

export class ToolboxUpdaterService extends Context.Service<
  ToolboxUpdaterService,
  {
    readonly due: (settings: Settings, now?: number, stamp?: string) => Effect.Effect<boolean>;
    readonly updateTools: (
      stamp?: string,
      feeds?: Feeds,
      tools?: readonly Tool[],
      state?: string,
    ) => Effect.Effect<void, ToolboxFailed>;
    readonly processes: Effect.Effect<string, ToolboxFailed>;
    // Records since when `want` waits behind `have`; the hub warns when that gets long. No `want` clears it.
    readonly noteWaiting: (
      have: string,
      want: string,
      path?: string,
      now?: number,
    ) => Effect.Effect<void, ToolboxFailed>;
    readonly alignT3: (ps: string, waiting?: string, state?: string) => Effect.Effect<Aligned, ToolboxFailed>;
    // Restarts t3 mid-turn; T3 resumes cut-off turns itself, so nothing is sent to them.
    readonly resumeT3: (waiting?: string) => Effect.Effect<void, ToolboxFailed>;
    // Restarts a running account pool onto a newer TeamClaude while idle (a restart cuts requests in flight).
    readonly alignPool: (started?: string) => Effect.Effect<Aligned, ToolboxFailed>;
  }
>()('agentlab/toolbox/ToolboxUpdaterService') {
  static make(options: UpdaterOptions = {}) {
    return Effect.gen(function* make() {
      const exec = yield* ToolboxExecService;
      const tools = yield* ToolboxToolsService;
      const t3 = yield* ToolboxT3Client;
      const pollMs = options.pollMs ?? 5000;

      const due = (settings: Settings, now = Date.now(), stamp = STAMP) =>
        Effect.sync(() => {
          let stampedAt: number | undefined;
          try {
            stampedAt = statSync(stamp).mtimeMs;
          } catch {
            stampedAt = undefined;
          }
          return dueAt(settings, now, stampedAt);
        });

      const updateTools = (stamp = STAMP, feeds: Feeds = FEEDS, list: readonly Tool[] = TOOLS, state = STATE) =>
        Effect.gen(function* updating() {
          log.info('updating tools');
          const outcomes = yield* tools.updateAll(feeds, list, state);
          log.info(
            Object.entries(outcomes)
              .map(([k, o]) => `${k} ${o}`)
              .join(', '),
          );
          yield* mkdir(dirname(stamp), { recursive: true });
          yield* Effect.try({
            try: () => {
              writeFileSync(stamp, '', { flag: 'a' }); // created when missing, left as it is otherwise
              const now = new Date();
              utimesSync(stamp, now, now);
            },
            catch: failed('stamp'),
          });
        }).pipe(Effect.mapError(failed('tools update')));

      const installedT3 = Effect.map(exec.run(['bash', '-lc', 't3 --version']), (p) =>
        p.code === 0 ? version(p.stdout) : '',
      );

      const processes = Effect.map(exec.run(['ps', '-eo', 'args']), (p) => p.stdout);

      // No T3 run in progress. An Accounts app that cannot say counts as busy.
      const idle = t3.busy.pipe(
        Effect.map((busy) => !busy),
        Effect.orElseSucceed(() => false),
      );

      // the file's `since` is epoch seconds: the agent's accounts service reads it for the hub
      const noteWaiting = (have: string, want: string, path = WAITING, now = Date.now() / SECOND_MS) =>
        Effect.gen(function* noting() {
          if (!want) {
            yield* rm(path, { force: true });
            return;
          }
          const old = yield* Effect.sync(() => {
            try {
              return readJson(path, Waiting);
            } catch {
              return undefined;
            }
          });
          const since = old?.installed === want && old.since ? old.since : now;
          yield* mkdir(dirname(path), { recursive: true });
          yield* writeJsonAtomicEffect(path, { installed: want, running: have, since });
        }).pipe(Effect.mapError(failed('t3 waiting')));

      // T3's server answers on its port within a minute of a restart.
      const t3Answers = Effect.gen(function* answering() {
        for (let i = 0; i < 12; i++) {
          if (yield* t3.up.pipe(Effect.orElseSucceed(() => false))) return true;
          yield* Effect.sleep(pollMs);
        }
        return false;
      });

      const alignT3 = (ps: string, waiting = WAITING, state = STATE) =>
        Effect.gen(function* aligning() {
          const have = runningT3(ps);
          const want = yield* installedT3;
          if (!have || !want) return 'unknown' satisfies Aligned;
          if (have === want) {
            yield* noteWaiting('', '', waiting);
            return 'current' satisfies Aligned;
          }
          if (!(yield* idle)) {
            log.info(`T3 ${want} is installed but ${have} is running and a turn is in progress; trying again later`);
            yield* noteWaiting(have, want, waiting);
            return 'busy' satisfies Aligned;
          }
          log.info(`restarting T3 ${have} -> ${want} (idle)`);
          yield* t3.restart;
          yield* noteWaiting('', '', waiting);
          if (!(yield* t3Answers)) {
            log.warn(`T3 ${want} does not answer after the restart; going back to ${have} and holding ${want}`);
            yield* tools.holdT3(want, have, state);
            yield* t3.restart;
          }
          return 'restarted' satisfies Aligned;
        });

      const resumeT3 = (waiting = WAITING) =>
        Effect.gen(function* resuming() {
          log.info('restarting T3 although a turn is running; T3 resumes it after the restart');
          yield* t3.restart;
          yield* noteWaiting('', '', waiting);
        });

      const alignPool = (started = POOL_VERSION) =>
        Effect.gen(function* aligning() {
          let have: string;
          try {
            have = version(readFileSync(started, 'utf8'));
          } catch {
            return 'unknown' satisfies Aligned; // not running
          }
          const p = yield* exec.run(['bash', '-lc', 'teamclaude --version']);
          const want = p.code === 0 ? version(p.stdout) : '';
          if (!have || !want || have === want) return have && have === want ? 'current' : 'unknown';
          if (!(yield* idle)) return 'busy' satisfies Aligned;
          log.info(`restarting the account pool ${have} -> ${want} (idle)`);
          yield* exec.run([...SUPERVISOR, 'restart', 'pool']);
          return 'restarted' satisfies Aligned;
        });

      return { due, updateTools, processes, noteWaiting, alignT3, resumeT3, alignPool };
    });
  }

  static layer(
    options: UpdaterOptions = {},
  ): Layer.Layer<ToolboxUpdaterService, never, ToolboxExecService | ToolboxToolsService | ToolboxT3Client> {
    return Layer.effect(ToolboxUpdaterService, ToolboxUpdaterService.make(options));
  }
}
