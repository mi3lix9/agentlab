// Making the host match [host_agent]: on, its folders, tools, settings and running unit; off, no unit. `settle` is apply's
// step (skipped while nothing it is made of changed) and `setup` is `agentctl host-agent setup`.
import { createHash } from 'node:crypto';
import { Context, Effect, Layer } from 'effect';
import { mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Failed, OUT, Plan, REPO, Util, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { Verified, type VerifiedApi } from '@/core/verified.ts';
import { PrivilegesFoldersService } from '@/features/privileges/index.ts';
import { pins as pinned, StacksPinsService, type StacksPins } from '@/features/stacks/index.ts';
import { HostAgentCodeIndexService, type HostAgentCodeIndex } from './codeindex.service.ts';
import { HostAgentEnvironmentService, type HostAgentEnvironment } from './environment.service.ts';
import { HostAgentFilesService, type HostAgentFiles } from './files.service.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';
import { HostAgentSettingsService, type HostAgentSettings } from './settings.service.ts';
import { HostAgentStateService, type HostAgentState } from './state.service.ts';
import {
  ACCOUNTS_POLL_S,
  ACCOUNTS_POLLS,
  AGENTS_MD,
  appliedPath,
  bounce,
  CLAUDE_MD,
  CLAUDE_SETTINGS,
  claudeSettings,
  codeIndexLink,
  CODEX_REQUIREMENTS,
  DROP_IN_PATH,
  dockerShim,
  dockerShimPath,
  folder,
  GITCONFIG,
  oldCodeIndex,
  path,
  POOL_SLICE,
  queueDir,
  restartAfterExit,
  SETTLED,
  SLOW_S,
  supervisorConf,
  t3Defaults,
  T3_SETTINGS,
  TOOLS_SCRIPT,
  UNIT,
  UNIT_PATH,
  unit,
  WRAPPERS,
  type Applied,
  type HostPaths,
  type SetupOptions,
} from './utils/hostagent.ts';

type Failure = Failed | TimeoutExpired;

export interface HostAgentEnsure {
  // What the host agent is, hashed: the sources of this feature (what apply does to it), [host_agent] and what it
  // renders from it, what is installed in its folders and the code index it links. The same again as a clean apply left
  // it, running in the pool, means apply would change nothing.
  readonly settledKey: (cfg: Cluster, paths?: HostPaths) => Effect.Effect<string, Failure>;
  // `ensure` for apply: left out while the host agent is what a clean apply left, running in the pool; then only an
  // Accounts that started before this release is restarted. Not looked at again: the T3 projects, the code index's
  // version and cache, the folders containers can write (the doctor's host-agent checks do, as does the next full apply,
  // for a day at most).
  readonly settle: (cfg: Cluster, plan: Plan, movingIntoPool: boolean) => Effect.Effect<void, Failure>;
  // Make the host match [host_agent]. start=false writes everything but never touches systemd (a setup into a throwaway
  // root). movingIntoPool: the job moving its folder into the pool (poolfolders.ts) stops and starts it after this
  // agentctl, so this restarts nothing.
  readonly ensure: (
    cfg: Cluster,
    plan: Plan,
    start?: boolean,
    movingIntoPool?: boolean,
    paths?: HostPaths,
  ) => Effect.Effect<void, Failure>;
  // `agentctl host-agent setup`: the host agent's part of apply alone. --root writes a fresh setup under a throwaway
  // folder (its home, folders and unit) to inspect, and starts nothing.
  readonly setup: (cfg: Cluster, opts: SetupOptions) => Effect.Effect<{ root: string; changes: number }, Failure>;
}

export class HostAgentEnsureService extends Context.Service<HostAgentEnsureService, HostAgentEnsure>()(
  'agentlab/host-agent/HostAgentEnsureService',
) {
  static make(
    util: UtilApi,
    verified: VerifiedApi,
    probe: HostAgentProbe,
    files: HostAgentFiles,
    settings: HostAgentSettings,
    codeIndex: HostAgentCodeIndex,
    state: HostAgentState,
    environment: HostAgentEnvironment,
    pins: StacksPins,
  ): HostAgentEnsure {
    const { host } = probe;
    const privileged = PrivilegesFoldersService.make(util);

    // Runs `effect`, and says what it was when it took SLOW_S or more: a host agent that needs nothing takes no time.
    const lapped = <A, E>(what: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.gen(function* lapping() {
        const began = yield* util.monotonic;
        return yield* effect.pipe(
          Effect.ensuring(
            Effect.gen(function* said() {
              const took = (yield* util.monotonic) - began;
              if (took >= SLOW_S) yield* util.say(`  host agent: ${what} took ${took.toFixed(1)}s`);
            }),
          ),
        );
      });

    // the hash of every source file of this feature: a change to what apply does invalidates what it recorded
    const sources = Effect.sync(() => {
      const hash = createHash('sha256');
      for (const dir of [import.meta.dir, join(import.meta.dir, 'utils')]) {
        for (const file of readdirSync(dir)
          .filter((f) => f.endsWith('.ts'))
          .sort()) {
          hash.update(readFileSync(join(dir, file)));
        }
      }
      return hash.digest('hex');
    });

    const settledKey = (cfg: Cluster, given?: HostPaths): Effect.Effect<string, Failure> =>
      Effect.gen(function* keying() {
        const ha = cfg.host_agent;
        const home = ha.home;
        const paths = given ?? (yield* host.paths);
        const hook = `${folder(cfg)}/bin/use-t3-threads`;
        const read = [
          supervisorConf(cfg),
          paths.unit,
          dockerShimPath(cfg),
          `${home}/.claude/settings.json`,
          paths.codexRequirements,
          `${home}/${CLAUDE_MD}`,
          `${home}/${AGENTS_MD}`,
          `${home}/${T3_SETTINGS}`,
          appliedPath(cfg),
          `${home}/${GITCONFIG}`,
        ];
        const link = codeIndexLink(cfg);
        const contents: [string | undefined, number | undefined][] = [];
        for (const p of read) contents.push([yield* util.readText(p), yield* probe.modeOf(p)]);
        const folders: boolean[] = [];
        for (const f of [folder(cfg), home, ha.workspace, `${folder(cfg)}/bin`, `${folder(cfg)}/run`, queueDir(cfg)]) {
          folders.push(yield* util.isDir(f));
        }
        const wrappers: string[] = [];
        for (const name of WRAPPERS) wrappers.push(yield* probe.realpath(`${folder(cfg)}/bin/${name}`));
        const olds: boolean[] = [];
        for (const p of oldCodeIndex(cfg)) olds.push(yield* probe.lexists(p));
        return yield* verified.keyOf(
          SETTLED,
          yield* sources,
          ha,
          cfg.auth.admins[0],
          yield* environment.supervisord(cfg),
          unit(cfg),
          dockerShim(),
          t3Defaults(cfg),
          pinned.codeIndexVersion(yield* pins.builds(cfg)),
          yield* settings.codexRequirements(undefined, hook),
          contents,
          folders,
          [yield* probe.modeOf(home), yield* probe.modeOf(paths.codeIndexCache), yield* util.exists(paths.dropIn)],
          yield* state.missingTools(home),
          wrappers,
          (yield* probe.lexists(link)) ? yield* Effect.sync(() => readlinkSync(link)) : '',
          olds,
        );
      });

    // Only Accounts runs release code: restarting it alone keeps T3, and the chat running this, up.
    const restartAccounts = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failure> =>
      Effect.asVoid(
        plan.change('restart the host agent’s Accounts on the new release', [
          'supervisorctl',
          '-c',
          supervisorConf(cfg),
          'restart',
          'accounts',
        ]),
      );

    // The vendors' installers into its HOME; a failure is a warning, the rest of apply goes on.
    const installTools = (cfg: Cluster): Effect.Effect<void, Failure> =>
      Effect.gen(function* installing() {
        const home = cfg.host_agent.home;
        const env = { ...process.env, HOME: home, PATH: path(cfg), BUN_INSTALL: `${home}/.bun` };
        const [rc, out] = yield* util.run(['bash', TOOLS_SCRIPT], { check: false, env, cwd: home });
        for (const line of out.split('\n')) {
          if (line.startsWith('changed') || line.startsWith('FAILED')) yield* util.say(`  ${line}`);
        }
        if (rc)
          yield* util.warn(
            `the host agent's tools are not all installed (exit ${rc}): see ${home}/logs, then apply again`,
          );
      });

    const writeUnit = (paths: HostPaths, text: string, start: boolean): Effect.Effect<void, Failure> =>
      Effect.gen(function* writing() {
        yield* util.writeAtomic(paths.unit, text);
        if (!start) return;
        yield* util.run(['systemctl', 'daemon-reload']);
        yield* util.run(['systemctl', 'enable', '-q', UNIT]);
      });

    const removeUnit = (paths: HostPaths, start: boolean): Effect.Effect<void, Failure> =>
      Effect.gen(function* removing() {
        if (start) yield* util.run(['systemctl', 'disable', '-q', '--now', UNIT], { check: false });
        yield* Effect.sync(() => {
          unlinkSync(paths.unit);
        });
        if (start) yield* util.run(['systemctl', 'daemon-reload']);
      });

    // the host agent's supervisor files and its unit, then (re)started when something it runs from changed
    const settleUnit = (
      cfg: Cluster,
      plan: Plan,
      start: boolean,
      movingIntoPool: boolean,
      paths: HostPaths,
    ): Effect.Effect<void, Failure> =>
      Effect.gen(function* unitSettling() {
        const ha = cfg.host_agent;
        const confChanged = yield* files.write(
          plan,
          `write ${supervisorConf(cfg)}`,
          supervisorConf(cfg),
          yield* environment.supervisord(cfg),
        );
        const shim = dockerShimPath(cfg);
        yield* files.write(
          plan,
          `write ${shim} (containers the host agent starts join ${POOL_SLICE})`,
          shim,
          dockerShim(),
          0o755,
        );
        yield* files.chmod(plan, shim, 0o755);
        if (ha.user) {
          // rootless: its folder and the code index cache's are the user's (files apply just wrote as root included),
          // and the folder above the cache's is readable: codebase-memory-mcp opens each folder up to its cache
          const cacheDir = dirname(paths.codeIndexCache);
          yield* files.chmod(plan, dirname(cacheDir), 0o755);
          const owned = [folder(cfg), cacheDir];
          const [, other] = yield* util.run(['find', ...owned, '!', '-user', ha.user, '-print', '-quit'], {
            check: false,
          });
          if (other.trim()) {
            yield* plan.change(`hand ${owned.join(' and ')} to ${ha.user}`, ['chown', '-R', `${ha.user}:`, ...owned]);
          }
        }
        const active = start && (yield* host.active);
        // a running unit changes slice only on a stop and a start, never on a restart
        const moving = active ? !(yield* host.cgroup).startsWith(`/${POOL_SLICE}/`) : false;
        const text = unit(cfg);
        const unitChanged = yield* util.differs(paths.unit, text);
        if (unitChanged) {
          yield* plan.change(`write ${paths.unit}`, null, writeUnit(paths, text, start));
          if (plan.dry)
            for (const line of (yield* files.diff(paths.unit, text)).split('\n')) yield* util.say(`      ${line}`);
        }
        if (yield* util.exists(paths.dropIn)) {
          yield* plan.change(
            `remove ${paths.dropIn} (the unit sets the slice itself now)`,
            null,
            Effect.gen(function* dropping() {
              yield* Effect.sync(() => {
                unlinkSync(paths.dropIn);
              });
              if (start) yield* util.run(['systemctl', 'daemon-reload']);
            }),
          );
        }
        if (movingIntoPool) return;
        if (start && active && !(confChanged || unitChanged || moving) && (yield* host.accountsStale(cfg))) {
          yield* restartAccounts(cfg, plan);
          return;
        }
        if (!start || !(confChanged || unitChanged || moving || !active)) return;
        const what = moving
          ? `move the host agent (T3 on ${ha.address}:${ha.port}) into ${POOL_SLICE}: stop it, then start it`
          : `${active ? 'restart' : 'start'} the host agent (T3 on ${ha.address}:${ha.port})`;
        if (yield* host.insideUnit) {
          // run from the host agent's own terminal: restarting it now would kill this agentctl before it is done
          yield* plan.change(`${what} once this agentctl exits`, restartAfterExit(process.pid, moving));
          return;
        }
        yield* plan.change(what, moving ? ['sh', '-c', bounce(moving)] : ['systemctl', 'restart', UNIT]);
      });

    // whether its Accounts app answers, polled for ACCOUNTS_POLLS rounds: a unit just started takes a while to
    const accountsAnswer = (cfg: Cluster, patient: boolean): Effect.Effect<boolean> =>
      Effect.gen(function* waiting() {
        for (let round = 0; round < (patient ? ACCOUNTS_POLLS : 1); round++) {
          if (yield* host.answers(cfg)) return true;
          if (patient && round === 0) yield* util.say('  host agent: waiting for its T3 to answer');
          if (patient) yield* util.sleep(ACCOUNTS_POLL_S);
        }
        return false;
      });

    // The configured projects into its T3, and a note of what agentctl set. Needs its Accounts app up: when it does not
    // answer, no project is added, nothing is noted, and a warning says so (the next apply adds them). `patient`: the
    // unit was started by this run, so it is waited for.
    const addProjects = (
      cfg: Cluster,
      plan: Plan,
      last: Applied,
      start: boolean,
      patient: boolean,
    ): Effect.Effect<void, Failure> =>
      Effect.gen(function* projecting() {
        if (cfg.host_agent.projects.length && start && !plan.dry && !(yield* accountsAnswer(cfg, patient))) {
          yield* util.warn(
            "the host agent's T3 projects are not added: its Accounts app does not answer yet (agentctl apply adds them once it does)",
          );
          return;
        }
        const added = yield* lapped('T3’s projects', settings.projects(cfg, plan, last));
        const applied: Applied = { t3: t3Defaults(cfg), projects: added };
        if (!Bun.deepEquals(yield* state.readApplied(cfg), applied) || !(yield* util.isFile(appliedPath(cfg)))) {
          yield* files.write(
            plan,
            'note what agentctl set in the host agent',
            appliedPath(cfg),
            `${JSON.stringify(applied, null, 2)}\n`,
          );
        }
      });

    const ensure = (
      cfg: Cluster,
      plan: Plan,
      start = true,
      movingIntoPool = false,
      given?: HostPaths,
    ): Effect.Effect<void, Failure> =>
      Effect.gen(function* ensuring() {
        const ha = cfg.host_agent;
        const paths = given ?? (yield* host.paths);
        if (!ha.enabled) {
          if (yield* util.exists(paths.unit)) {
            yield* plan.change(
              `turn the host agent off (its files stay in ${folder(cfg)})`,
              null,
              removeUnit(paths, start),
            );
          }
          return;
        }
        const unsafe = yield* lapped(
          'looking at the containers’ mounts',
          ha.projects.length || ha.context
            ? Effect.flatMap(state.containerWritable(cfg), (writable) => state.unsafePaths(cfg, writable))
            : Effect.succeed([] as [string, string][]),
        );
        for (const [p, mount] of unsafe) {
          yield* util.warn(
            `the host agent leaves out ${p}: a container can write it (through ${mount}), and it runs as root`,
          );
        }
        const safe: Cluster = {
          ...cfg,
          host_agent: {
            ...ha,
            projects: ha.projects.filter((p) => !unsafe.some(([u]) => u === p.path)),
            context: unsafe.some(([u]) => u === ha.context) ? '' : ha.context,
          },
        };
        const folders = [folder(cfg), ha.home, ha.workspace, `${folder(cfg)}/bin`, `${folder(cfg)}/run`, queueDir(cfg)];
        for (const f of [...folders, paths.codeIndexCache]) {
          if (!(yield* util.isDir(f))) {
            yield* plan.change(
              `create ${f}`,
              null,
              Effect.sync(() => mkdirSync(f, { recursive: true, mode: 0o700 })),
            );
          }
        }
        yield* files.chmod(plan, ha.home, 0o700);
        yield* files.chmod(plan, paths.codeIndexCache, 0o700);
        for (const name of WRAPPERS) {
          const link = `${folder(cfg)}/bin/${name}`;
          const target = join(REPO, 'image', name);
          if ((yield* probe.realpath(link)) !== (yield* probe.realpath(target))) {
            yield* plan.change(
              `link ${name} for the host agent`,
              null,
              Effect.gen(function* linking() {
                const there = yield* probe.lexists(link);
                yield* Effect.sync(() => {
                  if (there) unlinkSync(link);
                  symlinkSync(target, link);
                });
              }),
            );
          }
        }
        const missing = yield* state.missingTools(ha.home);
        if (missing.length) {
          yield* plan.change(`install the host agent's ${missing.join(', ')}`, null, installTools(cfg));
        }
        yield* lapped('the code index', codeIndex.ensure(cfg, plan));
        const claudeFile = `${ha.home}/.claude/settings.json`;
        if (!(yield* util.exists(claudeFile))) {
          const text = `${JSON.stringify(CLAUDE_SETTINGS, null, 2)}\n`;
          yield* files.write(plan, "set the host agent's Claude Code to auto mode", claudeFile, text);
        }
        const hook = `${folder(cfg)}/bin/use-t3-threads`;
        const hooked = claudeSettings(yield* util.readText(claudeFile), hook);
        if (hooked !== undefined) {
          yield* files.write(plan, "send the host agent's Claude Code helpers to T3 child threads", claudeFile, hooked);
        }
        const requirements = yield* settings.codexRequirements(yield* util.readText(paths.codexRequirements), hook);
        if (requirements !== undefined && (yield* util.differs(paths.codexRequirements, requirements))) {
          yield* plan.change(
            'make the folder for the Codex requirements',
            null,
            Effect.sync(() => {
              mkdirSync(dirname(paths.codexRequirements), { recursive: true });
            }),
          );
          yield* files.write(
            plan,
            "send the host agent's Codex helpers to T3 child threads",
            paths.codexRequirements,
            requirements,
            0o644,
          );
        }
        yield* settings.contextFiles(safe, plan);
        const last = yield* state.readApplied(cfg);
        yield* settings.t3Settings(safe, plan, last);
        yield* lapped('git’s safe folders', settings.safeDirectories(safe, plan));
        yield* settleUnit(cfg, plan, start, movingIntoPool, paths);
        // T3's projects go in through the host agent's Accounts app, so only once its unit is installed and running
        yield* addProjects(safe, plan, last, start, !movingIntoPool);
      });

    const settle = (cfg: Cluster, plan: Plan, movingIntoPool: boolean): Effect.Effect<void, Failure> =>
      Effect.gen(function* settling() {
        const key = cfg.host_agent.enabled && !plan.dry && !movingIntoPool ? yield* settledKey(cfg) : '';
        if (
          key &&
          (yield* verified.fresh(cfg, SETTLED, key)) &&
          (yield* host.active) &&
          (yield* host.cgroup).startsWith(`/${POOL_SLICE}/`)
        ) {
          if (yield* host.accountsStale(cfg)) yield* restartAccounts(cfg, plan);
          return;
        }
        const warned = OUT.warned;
        yield* ensure(cfg, plan, true, movingIntoPool);
        if (key && OUT.warned === warned && (yield* host.active)) {
          yield* verified.record(cfg, SETTLED, yield* settledKey(cfg));
        }
      });

    const setup = (cfg: Cluster, opts: SetupOptions): Effect.Effect<{ root: string; changes: number }, Failure> =>
      Effect.gen(function* setting() {
        if (!cfg.host_agent.enabled) {
          return yield* new Failed('the host agent is off: set [host_agent] enabled = true first');
        }
        if (!opts.dry && !opts.root) yield* util.needRoot('agentctl host-agent setup');
        let target = cfg;
        let paths = yield* host.paths;
        const root = opts.root ? resolvePath(opts.root) : '';
        if (root) {
          yield* privileged.requireRootOnly('the --root folder', root);
          const ha = cfg.host_agent;
          target = { ...cfg, host_agent: { ...ha, home: `${root}${ha.home}`, workspace: `${root}${ha.workspace}` } };
          paths = {
            ...paths,
            unit: `${root}${UNIT_PATH}`,
            dropIn: `${root}${DROP_IN_PATH}`,
            codexRequirements: `${root}${CODEX_REQUIREMENTS}`,
          };
        }
        const before = OUT.changes.length;
        yield* util.say(
          `${opts.dry ? 'Dry run: ' : ''}the host agent${root ? ` under ${root} (systemd left alone)` : ''}`,
        );
        yield* ensure(target, new Plan(opts.dry, util), !root, false, paths);
        const changes = OUT.changes.length - before;
        if (!changes) yield* util.say('  nothing to change');
        return { root, changes };
      });

    return { settledKey, settle, ensure, setup };
  }

  static layer: Layer.Layer<
    HostAgentEnsureService,
    never,
    | Util
    | Verified
    | HostAgentProbeService
    | HostAgentFilesService
    | HostAgentSettingsService
    | HostAgentCodeIndexService
    | HostAgentStateService
    | HostAgentEnvironmentService
    | StacksPinsService
  > = Layer.effect(
    HostAgentEnsureService,
    Effect.gen(function* made() {
      return HostAgentEnsureService.of(
        HostAgentEnsureService.make(
          yield* Util,
          yield* Verified,
          yield* HostAgentProbeService,
          yield* HostAgentFilesService,
          yield* HostAgentSettingsService,
          yield* HostAgentCodeIndexService,
          yield* HostAgentStateService,
          yield* HostAgentEnvironmentService,
          yield* StacksPinsService,
        ),
      );
    }),
  );
}
