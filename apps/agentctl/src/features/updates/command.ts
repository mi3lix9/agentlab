// `agentctl update`: fast-forward pull, host packages added since the install, images, apply, then wait for busy
// agents ([updates] on_busy). Effects only; what it says and shows that needs no machine is utils/update.ts.
import { join } from 'node:path';
import { runtime } from '@agentlab/core/runtime';
import { plural } from '@agentlab/core/text-rules';
import { importedFiles } from '@agentlab/platform/imports';
import { Cause, Context, Effect, Layer } from 'effect';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Steps, type StepsApi } from '@/core/steps.ts';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { CHECKOUT, errorText, Failed, g, LAUNCHER, OUT, Plan, stamp, Util, type UtilApi } from '@/core/util.ts';
import type { NextStep, Tone } from '@/core/utils/look.ts';
import { moveTo, stateOf } from '@/core/utils/machine.ts';
import { Verified, type VerifiedApi } from '@/core/verified.ts';
import { ApplyCommand, type Apply } from '@/features/apply/command.ts';
import { CodeIndexService, codeindex, type CodeIndex } from '@/features/code-index/index.ts';
import { CompanionsTemplateService, type CompanionsTemplate } from '@/features/companions/index.ts';
import { deps, DepsService, type Deps } from '@/features/deps/index.ts';
import { HostAgentStateService, type HostAgentState } from '@/features/host-agent/index.ts';
import { PrivilegesService, type Privileges } from '@/features/privileges/index.ts';
import { SafeguardsStoragegcService, type SafeguardsStoragegc } from '@/features/safeguards/index.ts';
import { SetupInstallService, type SetupInstall } from '@/features/setup/index.ts';
import {
  deploy as stackFiles,
  images as imageNames,
  render,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksPinsService,
  StacksRenderService,
  type StackKind,
  type StacksDeploy,
  type StacksHealth,
  type StacksImages,
  type StacksPins,
  type StacksRender,
} from '@/features/stacks/index.ts';
import { UpdatesHostService, type UpdatesHost } from './host.service.ts';
import { Progress, type UpdateEvent } from './machine.ts';
import { UpdatesOverlayService, type UpdatesOverlay } from './overlay.service.ts';
import { UpdatesRecordsService, type UpdatesRecords } from './record.service.ts';
import { UpdatesReloadService, type UpdatesReload } from './reload.service.ts';
import { UpdatesRolloutService, type UpdatesRollout } from './rollout.service.ts';
import { UpdatesSafeupdateService, type UpdatesSafeupdate } from './safeupdate.service.ts';
import { fetchArgs, ghToken, githubRepo, hostAgentNotSignedIn, TOKEN_ENV } from './utils/gitauth.ts';
import { HEAVY_WAIT_S } from './utils/safeupdate.ts';
import type { Reloaded } from './utils/reload.ts';
import type { RunFailure } from './utils/types.ts';
import {
  agentsLine,
  APPLY_ENTRY,
  APPLY_VERIFIED,
  cannotFastForward,
  CHECK_EVERY_S,
  guardLines,
  LAUNCHED_ENV,
  localChanges,
  logPath,
  nextStepsOf,
  NOTHING,
  noSignersFile,
  notCheckout,
  notSigned,
  notSshSigned,
  OTHER_STEPS,
  pullResult,
  signInsMatter,
  STARTED_ENV,
  statePath,
  STEP,
  stuckError,
  summaryLine,
  templatesLine,
  WORKSPACE_FILES,
  type AgentStep,
  type OnBusy,
  type Outcome,
  type UpdateOptions,
  type UpdateRecord,
  type Waited,
} from './utils/update.ts';

// What the update is built over.
export interface UpdatesWiring {
  util: UtilApi;
  verified: VerifiedApi;
  treehash: TreehashApi;
  steps: StepsApi; // draws a step's progress, whichever steps are drawing
  apply: Apply;
  deploy: StacksDeploy;
  health: StacksHealth;
  images: StacksImages;
  pins: StacksPins;
  renderSvc: StacksRender;
  safe: UpdatesSafeupdate;
  reload: UpdatesReload;
  rollout: UpdatesRollout;
  overlay: UpdatesOverlay;
  records: UpdatesRecords;
  host: UpdatesHost;
  index: CodeIndex;
  depsSvc: Deps;
  hostAgent: HostAgentState;
  install: SetupInstall;
  storagegc: SafeguardsStoragegc;
  template: CompanionsTemplate;
  privileges: Privileges;
  makeSteps: (quiet: boolean) => StepsApi; // the steps one run draws
  shown: WeakSet<object>; // errors the failure panel already showed in full: the command's own error line leaves them out
}

// What the part of an update before the apply ended with: the record of an update that ended there, or what carries on.
type Prepared =
  | { kind: 'done'; record: UpdateRecord }
  | { kind: 'ready'; from: string; previous: Record<string, string> | null; built: string[] };

type Fails = Failed | RunFailure;

export interface UpdatesCommandApi {
  readonly shown: WeakSet<object>;
  // what an apply works from: the code it can run (the files apply's command reaches through its imports, in agentctl
  // and the packages it uses: a change to the rest of agentctl, the hub or Docket changes no apply), the cluster file,
  // every file it renders and the images the stacks run
  applyKey(cfg: Cluster, configPath: string): Effect.Effect<string, Fails>;
  // whether a full apply already saw all of that (within the last day), and every stack runs on its images' newest
  // builds: then apply has nothing to do, and its round of checks (about half a minute) is left out
  unchanged(cfg: Cluster, key: string): Effect.Effect<boolean, Fails>;
  last(cfg: Cluster): Effect.Effect<UpdateRecord>;
  record(cfg: Cluster, result: UpdateRecord): Effect.Effect<UpdateRecord>;
  git(args: string[], check?: boolean): Effect.Effect<[number, string], Fails>;
  head: Effect.Effect<string, Fails>;
  // fast-forward the checkout to origin/<branch>: [from, to]; with `cfg` and [updates] git_auth = "host-agent", a
  // GitHub origin is fetched with the host agent's GitHub sign-in
  pull(branch: string, cfg?: Cluster): Effect.Effect<[string, string], Fails>;
  // [[run id, thread id]] of T3 turns without a finished status, as the agent reports them; none when it is stopped or
  // can't answer
  inflight(cfg: Cluster, agent: AgentCfg): Effect.Effect<[string, string][], Fails>;
  // restart a busy agent anyway (T3 resumes the cut-off turns itself): the chats that were mid-turn
  resume(
    cfg: Cluster,
    agent: AgentCfg,
    kind: StackKind,
    key: string | null,
    plan: Plan,
  ): Effect.Effect<string[], Fails>;
  // agents apply left out because a T3 turn was running: a newer image, or a changed file, not live yet
  pendingAgents(cfg: Cluster): Effect.Effect<AgentCfg[], Fails>;
  // update each pending agent as soon as it's idle, for up to waitHours; then defer or resume the rest
  waitForAgents(cfg: Cluster, plan: Plan, waitHours: number, onBusy: OnBusy): Effect.Effect<Waited, unknown>;
  // what the next release would change of this install's dependency versions, onto the checkout's HEAD as it is (no
  // fetch): read only, for `agentctl update --dry-run`; `before`: the release the install runs now
  preview(cfg: Cluster, before?: string): Effect.Effect<{ deps: string[]; guard: string[] }, Fails>;
  // the release left accepted package upgrades out (main's bun.lock moved on): the watcher runs the deps job now, so they
  // come back on this release soon; best effort: the update never fails for it
  depsAgain(cfg: Cluster, release?: string): Effect.Effect<void, unknown>;
  // what the safe-update checks say now: heavy work, and where a failed deploy would go back to
  guardPreview: Effect.Effect<string[], Fails>;
  // run this same command again on the code just pulled: the launcher builds its release first; `checked`: the
  // heavy-work guard already cleared it, so the new code doesn't look again
  rerun(argv: string[], checked?: boolean): Effect.Effect<never>;
  // the update's start: the one a run before the pull carried over, else the launcher's, else now
  startedAt: Effect.Effect<number>;
  // what the agents ended at: "4/4 healthy", "3/4 healthy, 1 waits (busy)"
  agentsLine(cfg: Cluster, waited: Waited): Effect.Effect<string, Fails>;
  // what is left for someone to do after this update, each with the command or link that does it; none when all is well
  nextSteps(cfg: Cluster, r: UpdateRecord): Effect.Effect<NextStep[], unknown>;
  // after the deploy, the code index's program in every place a coding agent runs, and their indexes: a wrong or missing
  // program or a paused index is a failed line (the deploy stays), projects still building are fine; null when there is no place
  codeIndex(cfg: Cluster, steps: StepsApi): Effect.Effect<codeindex.Report | null, unknown>;
  runUpdate(cfg: Cluster, configPath: string, opts?: UpdateOptions): Effect.Effect<UpdateRecord, unknown>;
}

export class UpdatesCommand extends Context.Service<UpdatesCommand, UpdatesCommandApi>()(
  'agentlab/updates/UpdatesCommand',
) {
  static make(w: UpdatesWiring): UpdatesCommandApi {
    const { util, verified, treehash, apply, deploy, health, images, pins, renderSvc, safe, reload, rollout, overlay } =
      w;
    const { shown, records, host, index, depsSvc, hostAgent, install, storagegc, template, privileges } = w;

    const last = (cfg: Cluster): Effect.Effect<UpdateRecord> => records.last(cfg);
    const record = (cfg: Cluster, result: UpdateRecord): Effect.Effect<UpdateRecord> => records.record(cfg, result);

    const git = (args: string[], check = true): Effect.Effect<[number, string], Fails> =>
      util.run(['git', '-C', CHECKOUT, ...args], { check });

    // read-only on the checkout, which is root's: a caller who is not root is not told it has "dubious ownership"
    const head = Effect.suspend(() =>
      Effect.map(
        util.run(['git', '-c', `safe.directory=${CHECKOUT}`, '-C', CHECKOUT, 'rev-parse', '--short', 'HEAD']),
        ([, out]) => out.trim(),
      ),
    );

    // the commit the checkout is at, '' when it can't be told
    const safeHead = Effect.catchTag(head, 'Failed', () => Effect.succeed(''));

    // the host agent's GitHub token; null when it is off or not signed in to GitHub
    const hostAgentToken = (cfg: Cluster): Effect.Effect<string | null> =>
      Effect.gen(function* finding() {
        const ha = cfg.host_agent;
        if (!ha.enabled || !(yield* hostAgent.signedIn(ha.home))['gh']) return null;
        return ghToken((yield* hostAgent.readSignIn(ha.home, 'gh')) ?? null);
      });

    // origin/<branch> fetched: plainly, or with the host agent's GitHub sign-in when [updates] git_auth = "host-agent"
    // asks for it
    const fetch = (branch: string, cfg?: Cluster): Effect.Effect<void, Fails> =>
      Effect.gen(function* fetching() {
        if (cfg?.updates.git_auth === 'host-agent') {
          const repo = githubRepo((yield* git(['remote', 'get-url', 'origin'], false))[1]);
          if (repo) {
            const token = yield* hostAgentToken(cfg);
            if (!token) return yield* new Failed(hostAgentNotSignedIn(repo, cfg.host_agent.enabled));
            const [rc, out] = yield* util.run(['git', '-C', CHECKOUT, ...fetchArgs(repo, branch)], {
              check: false,
              env: { ...process.env, [TOKEN_ENV]: token, GIT_TERMINAL_PROMPT: '0' },
            });
            if (!rc) return;
            return yield* new Failed(
              `fetching ${repo} with the host agent's GitHub sign-in failed (it needs read access to the repository): ` +
                (out.trim().split('\n').at(-1) ?? ''),
            );
          }
          yield* util.warn('git_auth = "host-agent": origin is not a github.com repository; fetching without it');
        }
        yield* git(['fetch', '--quiet', 'origin', branch]);
      });

    // with [updates] signers_file set, a commit the checkout would move to must carry an SSH signature from one of its keys
    const verifySigned = (branch: string, cfg: Cluster): Effect.Effect<void, Fails> =>
      Effect.gen(function* verifying() {
        const file = cfg.updates.signers_file;
        if (!file) return;
        const target = `origin/${branch}`;
        const tip = (yield* git(['rev-parse', target]))[1].trim();
        if (tip === (yield* git(['rev-parse', 'HEAD']))[1].trim()) return;
        if ((yield* util.readText(file)) === undefined) return yield* new Failed(noSignersFile(file));
        // allowedSignersFile limits SSH signatures only: a GPG one would pass against root's own keyring
        const header = (yield* git(['cat-file', 'commit', target]))[1].split('\n\n')[0] ?? '';
        if (!/^gpgsig -----BEGIN SSH SIGNATURE-----$/m.test(header))
          return yield* new Failed(notSshSigned(branch, tip.slice(0, 7)));
        const [rc, out] = yield* git(
          ['-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${file}`, 'verify-commit', target],
          false,
        );
        if (rc) return yield* new Failed(notSigned(branch, tip.slice(0, 7), file, out.trim().split('\n').at(-1) ?? ''));
      });

    const pull = (branch: string, cfg?: Cluster): Effect.Effect<[string, string], Fails> =>
      Effect.gen(function* pulling() {
        if ((yield* git(['rev-parse', '--is-inside-work-tree'], false))[0])
          return yield* new Failed(notCheckout(CHECKOUT));
        const before = yield* head;
        yield* fetch(branch, cfg);
        if (cfg) yield* verifySigned(branch, cfg);
        const changed = (yield* git(['diff', '--name-only', 'HEAD']))[1].split('\n').filter((p) => p.trim());
        if (changed.length && (yield* git(['diff', '--quiet', `origin/${branch}`, '--', ...changed], false))[0])
          return yield* new Failed(localChanges(CHECKOUT, branch, changed.join(' ')));
        if (changed.length) {
          // a hotfix that upstream now carries word for word: the pull brings it back
          yield* git(['checkout', 'HEAD', '--', ...changed]);
          yield* util.say(`  dropped local changes origin/${branch} already has: ${changed.join(', ')}`);
        }
        if ((yield* git(['merge-base', '--is-ancestor', 'HEAD', `origin/${branch}`], false))[0])
          return yield* new Failed(cannotFastForward(CHECKOUT, branch));
        yield* git(['merge', '--ff-only', '--quiet', `origin/${branch}`]);
        return [before, yield* head] as [string, string];
      });

    const inflight = (cfg: Cluster, agent: AgentCfg): Effect.Effect<[string, string][], Fails> =>
      Effect.map(deploy.askT3(cfg, agent, runtime.inflight, {}), (got) => (typeof got === 'object' ? got.runs : []));

    const resume = (
      cfg: Cluster,
      agent: AgentCfg,
      kind: StackKind,
      key: string | null,
      plan: Plan,
    ): Effect.Effect<string[], Fails> =>
      Effect.gen(function* resuming() {
        const running = [...new Set((yield* inflight(cfg, agent)).map(([, thread]) => thread))].sort();
        yield* rollout.deployStack(cfg, `agentlab-agent-${agent.id}`, kind, key, plan, true);
        return running;
      });

    const pendingAgents = (cfg: Cluster): Effect.Effect<AgentCfg[], Fails> =>
      Effect.gen(function* pending() {
        const out: AgentCfg[] = [];
        for (const a of cfg.agents) {
          const stack = `agentlab-agent-${a.id}`;
          const path = stackFiles.composeFile(cfg, stack);
          if (!(yield* util.isFile(path)) || stackFiles.deployedThisRun(stack)) continue;
          const text = (yield* util.readText(path)) ?? '';
          if ((yield* deploy.changedSinceDeploy(cfg, stack, text)) || (yield* deploy.staleImages(cfg, stack)).length)
            out.push(a);
        }
        return out;
      });

    const applyKey = (cfg: Cluster, configPath: string): Effect.Effect<string, Fails> =>
      Effect.gen(function* keying() {
        const rendered = [...(yield* renderSvc.allFiles(cfg))].sort(([a], [b]) => a.localeCompare(b));
        const current = join(safe.releasesDir, 'current');
        const imported = yield* Effect.sync(() => importedFiles(current, [APPLY_ENTRY], OTHER_STEPS));
        const code = yield* treehash.hashTree(current, [...WORKSPACE_FILES, ...imported], 'apply');
        const text = (yield* util.readText(configPath)) ?? '';
        return yield* verified.keyOf(code, text, rendered, yield* images.ids(cfg));
      });

    const unchanged = (cfg: Cluster, key: string): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* checking() {
        if (!(yield* verified.fresh(cfg, APPLY_VERIFIED, key))) return false;
        const files = yield* renderSvc.allFiles(cfg);
        return yield* deploy.observing(
          Effect.gen(function* observing() {
            for (const [name] of render.stacks(cfg)) {
              const why = yield* deploy.whyDeploy(cfg, name, files.get(`compose/${name}/docker-compose.yml`) ?? '');
              if (why.kind !== 'current') return false;
            }
            return true;
          }),
        );
      });

    const waitForAgents = (
      cfg: Cluster,
      plan: Plan,
      waitHours: number,
      onBusy: OnBusy,
    ): Effect.Effect<Waited, unknown> =>
      Effect.gen(function* waiting() {
        const stacks = render.stacks(cfg);
        const agents = yield* pendingAgents(cfg);
        const step = new Map<string, AgentStep>(agents.map((a) => [a.id, stateOf(STEP, 'pending')]));
        const went: string[] = []; // updated or resumed, in the order they went
        const resumed: Record<string, string[]> = {};
        const deadline = (yield* util.now) + waitHours * 3600;
        const pending = (): AgentCfg[] => agents.filter((a) => step.get(a.id) === 'pending');
        const kindOf = (a: AgentCfg): Effect.Effect<[StackKind, string | null], Failed> => {
          const got = stacks.get(`agentlab-agent-${a.id}`);
          return got ? Effect.succeed(got) : Effect.fail(new Failed(`no stack for agent ${a.id}`));
        };

        while (pending().length) {
          for (const a of pending()) {
            if (!(yield* deploy.agentBusy(cfg, a))) {
              yield* util.say(`  ${a.id} is idle: updating it`);
              const [kind, key] = yield* kindOf(a);
              yield* apply.bridgedSeeds(cfg, plan); // with the chats its companions started while it was busy
              yield* rollout.deployStack(cfg, `agentlab-agent-${a.id}`, kind, key, plan, true);
              step.set(a.id, moveTo(STEP, step.get(a.id), 'updated'));
              went.push(a.id);
            }
          }
          if (!pending().length || (yield* util.now) >= deadline) break;
          yield* w.steps.progress({
            done: went.length,
            total: agents.length,
            item: `${pending()[0]?.id ?? ''} busy`,
          });
          yield* util.say(
            `  waiting for ${pending()
              .map((a) => a.id)
              .join(', ')} (a T3 turn is running); next check in 5 min`,
          );
          yield* util.sleep(CHECK_EVERY_S);
        }
        for (const a of pending()) {
          if (onBusy === 'resume') {
            const waited = waitHours ? `still busy after ${g(waitHours)} h` : 'busy';
            yield* util.say(`  ${a.id} ${waited}: restarting it (T3 resumes its turns)`);
            const [kind, key] = yield* kindOf(a);
            yield* apply.bridgedSeeds(cfg, plan);
            resumed[a.id] = yield* resume(cfg, a, kind, key, plan);
            step.set(a.id, moveTo(STEP, step.get(a.id), 'resumed'));
            went.push(a.id);
          } else {
            yield* util.say(`  ${a.id} still busy after ${g(waitHours)} h: its update waits for the next run`);
            step.set(a.id, moveTo(STEP, step.get(a.id), 'deferred'));
          }
        }
        if (went.length) yield* deploy.isolate(cfg, plan);
        return {
          updated: went,
          deferred: [...step].filter(([, s]) => s === 'deferred').map(([id]) => id),
          resumed,
        };
      });

    const guardPreview = Effect.gen(function* previewing() {
      const heavy = yield* safe.heavyWork;
      return guardLines(heavy, yield* safe.currentRelease, yield* safe.goodRelease, yield* safe.heldRelease);
    });

    const preview = (
      cfg: Cluster,
      before: string = join(safe.releasesDir, 'current'),
    ): Effect.Effect<{ deps: string[]; guard: string[] }, Fails> =>
      Effect.gen(function* previewing() {
        const dir = join(deps.dir(cfg), 'overlay');
        let lines = (yield* overlay.plan(dir, before)).lines;
        if (!lines.length) lines = ["deps: none change: this install's versions stay as they are"];
        yield* util.say(`  dry run: the release for ${yield* head} would take (nothing pulled, built or deployed)`);
        for (const l of lines) yield* util.say(`  ${l}`);
        const guard = yield* guardPreview;
        for (const l of guard) yield* util.say(`  ${l}`);
        return { deps: lines, guard };
      });

    const depsAgain = (
      cfg: Cluster,
      release: string = join(safe.releasesDir, 'current'),
    ): Effect.Effect<void, unknown> =>
      Effect.gen(function* again() {
        if (cfg.updates.deps === 'off') return;
        const dir = join(deps.dir(cfg), 'overlay');
        const skipped = Object.keys(yield* overlay.skippedIn(release, dir));
        if (!skipped.length) return;
        const key = yield* overlay.staleKeyIn(release, dir);
        // asked for this very state already: the deploys after it don't restart the job again
        if (key && (yield* overlay.said(dir, key, 'asked'))) return;
        yield* host.runDepsUpgrade(cfg).pipe(
          Effect.flatMap(() => (key ? overlay.say(dir, key, 'asked') : Effect.void)),
          Effect.flatMap(() =>
            util.say(`  deps: ${skipped.join(', ')} left out of this release: the dependency upgrade runs again now`),
          ),
          Effect.catchCause((cause) =>
            util.warn(
              `deps: ${skipped.join(', ')} left out of this release, and the dependency upgrade could not be started now ` +
                `(${(Cause.squash(cause) as Error).message}): it runs at its next schedule`,
            ),
          ),
        );
      });

    const rerun = (argv: string[], checked = true): Effect.Effect<never> =>
      privileges.exec([LAUNCHER, ...argv, ...(checked ? ['--pulled'] : [])]);

    const startedAt = Effect.gen(function* starting() {
      return Number(process.env[STARTED_ENV]) || Number(process.env[LAUNCHED_ENV]) || (yield* util.now);
    });

    // the pulled code takes over: the steps so far stay on screen, the new process carries on under them
    const handOver = (started: number, argv: string[], checked = true): Effect.Effect<never> =>
      Effect.suspend(() => {
        process.env[STARTED_ENV] = String(started);
        return rerun(argv, checked);
      });

    const agentsOf = (cfg: Cluster, waited: Waited): Effect.Effect<string, Fails> =>
      Effect.gen(function* healthy() {
        let up = 0;
        for (const a of cfg.agents) if ((yield* health.state(cfg, a))[0] === 'healthy') up++;
        return agentsLine(up, cfg.agents.length, waited);
      });

    const nextSteps = (cfg: Cluster, r: UpdateRecord): Effect.Effect<NextStep[], unknown> =>
      Effect.gen(function* next() {
        const missing: string[] = [];
        if (signInsMatter(cfg, r)) {
          const home = cfg.host_agent.home;
          const signedIn = yield* hostAgent.signedIn(home);
          const codexOff = yield* hostAgent.codexOff(home);
          for (const [name, ok] of Object.entries(signedIn))
            if (!ok && !(name === 'codex' && codexOff)) missing.push(name);
        }
        const held = (yield* depsSvc.read(cfg)).held;
        return nextStepsOf(cfg, r, missing, held.length);
      });

    const codeIndex = (cfg: Cluster, steps: StepsApi): Effect.Effect<codeindex.Report | null, unknown> =>
      Effect.gen(function* indexing() {
        const places = yield* index.survey(cfg, { tries: 3 });
        if (!places.length) return null;
        const r = codeindex.report(places);
        yield* util.say(`  code index: ${r.result}`);
        for (const n of r.notes) yield* util.say(`    ${n}`);
        if (r.tone === 'bad') yield* steps.failedCheck('code index', r.result, r.notes);
        else yield* steps.mark('code index', r.result, r.tone === 'ok', r.notes);
        return r;
      });

    // The update's machine, its state and steps written into update.json as it moves.
    const progressOf = (cfg: Cluster, scheduled: boolean): Effect.Effect<Progress> =>
      Effect.map(
        util.now,
        (at) =>
          new Progress(at, util.now, (p) =>
            Effect.gen(function* saving() {
              const kept = yield* last(cfg);
              yield* util.writeJson(
                statePath(cfg),
                { ...kept, at: stamp(), scheduled, state: p.state, steps: p.steps },
                2,
              );
            }),
          ),
      );

    const ended = (p: Progress): Effect.Effect<Pick<UpdateRecord, 'state' | 'steps' | 'release'>> =>
      Effect.map(safe.currentRelease, (release) => ({ state: p.state, steps: p.steps, release }));

    // A deploy that failed or came up unhealthy: the agent image back to the one before when it changed, then the last good
    // release back with its own apply. The error to fail with, saying what was rolled back.
    const rollBack = (
      cfg: Cluster,
      configPath: string,
      progress: Progress,
      previous: Record<string, string> | null,
      error: unknown,
      scheduled: boolean,
    ): Effect.Effect<Failed, Fails> =>
      Effect.gen(function* rollingBack() {
        const why = errorText(error);
        yield* progress.send({ type: 'unhealthy' }, why);
        const done: string[] = [];
        if (previous && (yield* rollout.agentImageChanged(cfg))) {
          const held = yield* rollout.rollBackAgentImage(cfg, new Plan(false, util), previous, why);
          done.push(`the agent image back to the one before${held.length ? `, holding ${held.join(', ')}` : ''}`);
        }
        const release = (yield* safe.rollbackTarget()) ? yield* safe.rollBack(configPath) : null;
        if (release?.to) done.push(`release ${release.to} back${release.error ? ` (${release.error})` : ''}`);
        const ok = done.length > 0 && !release?.error;
        const event: UpdateEvent = { type: ok ? 'rolledBack' : 'rollbackFailed' };
        yield* progress.send(event, done.join('; ') || 'nothing to roll back to');
        const message = done.length ? `${why}; rolled ${done.join(' and ')}` : why;
        yield* record(cfg, {
          scheduled,
          result: ok ? 'rolled_back' : 'failed',
          error: message,
          commit: yield* safeHead,
          ...(yield* ended(progress)),
          ...(release?.to ? { rolled_back_to: release.to } : {}),
        });
        return error instanceof Failed && !done.length ? error : new Failed(message);
      });

    // Everything before the apply: the heavy-work guard, the pull and the images; or the record of an update that ended there.
    const prepare = (
      cfg: Cluster,
      opts: UpdateOptions,
      run: {
        steps: StepsApi;
        progress: Progress;
        plan: Plan;
        scheduled: boolean;
        pulled: (argv: string[], checked?: boolean) => Effect.Effect<never>;
        close: (summary: string, r: UpdateRecord, tone?: Tone) => Effect.Effect<UpdateRecord, unknown>;
      },
    ): Effect.Effect<Prepared, unknown> =>
      Effect.gen(function* preparing() {
        const { steps, progress, plan, scheduled, pulled, close } = run;
        const branch = cfg.updates.branch;
        const held = process.env['AGENTLAB_HELD'];
        if (held && !opts.force) {
          // the launcher judged the checkout as it was: a newer commit on the branch is a new release, so pull first
          const [before, after] = yield* steps.run('pull code', pull(branch, cfg), pullResult);
          if (before !== after) {
            yield* util.say(
              `  agentlab ${before} -> ${after}: release ${held} stays held; continuing with the new code`,
            );
            delete process.env['AGENTLAB_HELD'];
            process.env['AGENTLAB_UPDATE_FROM'] = before;
            process.env['AGENTLAB_RELEASE_FROM'] = yield* safe.currentRelease;
            return yield* pulled(opts.argv ?? [], false);
          }
          yield* progress.send({ type: 'held' }, held);
          const why = `release ${held} was rolled back after it came up unhealthy: it waits for a newer commit or dependency change`;
          yield* util.say(`  ${why}`);
          yield* steps.mark('release', 'held', false);
          const out = yield* record(cfg, {
            scheduled,
            result: 'held',
            commit: yield* safeHead,
            ...(yield* ended(progress)),
          });
          return { kind: 'done', record: yield* close(why, out, 'warn') } satisfies Prepared;
        }
        if (opts.pulled) yield* progress.send({ type: 'clear' }, 'checked before the pull');
        else {
          const state = yield* steps.run(
            'heavy work',
            safe.guard(progress, { scheduled, force: opts.force ?? false }),
            (s) => (s !== 'deploying' ? 'still running' : opts.force ? 'not checked (--force)' : 'none'),
          );
          if (state !== 'deploying') {
            const why = progress.steps.at(-1)?.why ?? '';
            const out = yield* record(cfg, {
              scheduled,
              result: 'postponed',
              error: why,
              commit: yield* safeHead,
              ...(yield* ended(progress)),
            });
            if (state === 'refused') {
              return yield* new Failed(
                `heavy work is running (${why}): nothing was updated; try again later, or agentctl update --force`,
              );
            }
            const later = `heavy work still running after ${g(HEAVY_WAIT_S / 3600)} h: the update waits for its next run`;
            yield* util.say(`  ${later}`);
            return { kind: 'done', record: yield* close(later, out, 'warn') } satisfies Prepared;
          }
          const [before, after] = yield* steps.run('pull code', pull(branch, cfg), pullResult);
          if (before !== after) {
            yield* util.say(`  agentlab ${before} -> ${after}; continuing with the new code`);
            process.env['AGENTLAB_UPDATE_FROM'] = before;
            process.env['AGENTLAB_RELEASE_FROM'] = yield* safe.currentRelease; // where a failed deploy can go back to
            return yield* pulled(opts.argv ?? []);
          }
          yield* util.say(`  agentlab ${after} is current`);
        }
        const from = process.env['AGENTLAB_UPDATE_FROM'] || (yield* head);
        let previous: Record<string, string> | null = null;
        let built: string[] = [];
        if (imageNames.local(cfg)) {
          const needed = imageNames.needed(cfg).length;
          built = yield* steps.run(
            'build images',
            Effect.gen(function* building() {
              yield* install.basePackages(plan); // first: a failing image build leaves apply out
              yield* pins.pruneRolledBack(cfg);
              const stale = yield* images.stale(cfg);
              // an update that builds nothing has nothing to clean or to make room for: it is only refused at the block level
              yield* storagegc.guard(cfg, plan, 'The update', yield* storagegc.growth(cfg, stale), stale.length > 0);
              // the agent image a rollback goes back to, kept only when a new one is about to replace it
              if (stale.includes('agent')) previous = yield* images.keepPrevious(cfg);
              return yield* rollout.build(cfg, plan, previous);
            }),
            (b) => (b.length ? `${b.length}/${needed} built` : `${needed}/${needed} current`),
          );
        } else {
          const names = imageNames.needed(cfg);
          yield* steps.run(
            'pull images',
            Effect.gen(function* pulling() {
              yield* install.basePackages(plan);
              yield* pins.pruneRolledBack(cfg);
              yield* storagegc.guard(cfg, plan, 'The update');
              yield* images.pull(cfg, plan);
            }),
            () => `${names.length}/${names.length}`,
          );
        }
        return { kind: 'ready', from, previous, built } satisfies Prepared;
      }).pipe(
        Effect.tapError((error) =>
          error instanceof Failed && run.progress.state !== 'refused'
            ? Effect.gen(function* failing() {
                yield* record(cfg, {
                  scheduled: run.scheduled,
                  result: 'failed',
                  error: error.message,
                  commit: yield* safeHead,
                  ...(yield* ended(run.progress)),
                });
              })
            : Effect.void,
        ),
      );

    // From the apply to the services' health: what was applied, reloaded, merged into the companions and waited for.
    const deploying = (
      cfg: Cluster,
      configPath: string,
      opts: UpdateOptions,
      run: { steps: StepsApi; progress: Progress; plan: Plan; built: string[] },
    ) =>
      Effect.gen(function* deployingRelease() {
        const { steps, progress, plan, built } = run;
        const key = yield* applyKey(cfg, configPath);
        const skip = yield* unchanged(cfg, key);
        const applied = yield* steps.run(
          'apply',
          skip ? Effect.succeed(NOTHING) : apply.apply(cfg, configPath, false, null, false, null, false, false),
          (a) => {
            if (skip) return 'nothing changed since the last apply';
            const n = stackFiles.DEPLOYED.size;
            const files = a.changed_files.length ? `, ${a.changed_files.length} files changed` : '';
            const slowest = a.slow?.length ? ` (${a.slow.slice(0, 3).join(', ')})` : '';
            return `${n ? `${plural(n, 'stack')} deployed` : 'nothing to deploy'}${files}${slowest}`;
          },
        );
        // apply cleans after a deploy only
        if (built.length && !stackFiles.DEPLOYED.size) yield* storagegc.clean(cfg, plan);
        // the services whose code the new release changed restart where they are, side by side, each on its own health gate
        const reloaded: Reloaded = yield* steps.run(
          'reload',
          reload.reload(cfg, plan, undefined, [], opts.resumeNow ?? false),
          (r) => {
            const moved = [...r.restarted, ...r.host.map((u) => u.replace(/^agentlab-|\.service$/g, ''))];
            return moved.length ? `${moved.join(', ')} restarted in place` : 'no service needed a restart';
          },
        );
        // the companions come after the services they reach (the channels service, the hub), so none starts while one restarts
        const templates = yield* template.updateAll(cfg, plan);
        const line = templatesLine(templates);
        const notes = Object.entries(templates)
          .filter(([, r]) => r.asked_agent || r.result === 'conflict')
          .map(([name, r]) => `${name}: template ${r.result}${r.detail ? `: ${r.detail}` : ''}`);
        if (cfg.companions.length) yield* steps.mark('companion templates', line || 'up to date', true, notes);
        const u = cfg.updates;
        const [waitHours, onBusy]: [number, OnBusy] = opts.resumeNow ? [0, 'resume'] : [u.wait_hours, u.on_busy];
        const [waited] = yield* steps.run(
          'agents',
          Effect.gen(function* waitingForAgents() {
            const done = yield* waitForAgents(cfg, plan, waitHours, onBusy);
            if (done.updated.length) yield* health.waitReady(cfg);
            return [done, yield* agentsOf(cfg, done)] as const;
          }),
          ([, text]) => text,
        );
        // the agents recreated just now started on the current release: record it, so the next reload leaves them be
        if (waited.updated.length)
          yield* reload.reload(
            cfg,
            plan,
            undefined,
            reloaded.stuck.map((s) => s.job),
          );
        for (const id of waited.deferred)
          yield* steps.note(`${id} is busy (a T3 turn runs): its update waits for the next run`);
        yield* progress.send({ type: 'deployed' });
        const down = yield* steps.run('services', safe.servicesDown(cfg, reloaded.containers), (d) =>
          d ? 'unhealthy' : 'healthy',
        );
        if (down) return yield* new Failed(`came up unhealthy: ${down}`);
        yield* progress.send({ type: 'healthy' });
        yield* safe.markGood;
        if (!skip) yield* verified.record(cfg, APPLY_VERIFIED, key);
        return { applied, reloaded, templates, waited };
      });

    const updateSteps = (
      cfg: Cluster,
      configPath: string,
      opts: UpdateOptions,
      steps: StepsApi,
    ): Effect.Effect<UpdateRecord, unknown> =>
      Effect.gen(function* updating() {
        const started = yield* startedAt;
        const scheduled = opts.scheduled ?? false;
        const progress = yield* progressOf(cfg, scheduled);
        const plan = new Plan(false, util);
        // The summary and what is left to do, with the record it ends on.
        const close = (summary: string, r: UpdateRecord, tone: Tone = 'ok'): Effect.Effect<UpdateRecord, unknown> =>
          Effect.gen(function* closing() {
            const next = yield* nextSteps(cfg, r);
            if (steps.on) yield* util.writeAtomic(logPath(cfg), `${OUT.log.join('\n')}\n`);
            yield* steps.done(summary, next, tone);
            return { ...r, next };
          });
        const pulled = (argv: string[], checked = true): Effect.Effect<never> =>
          Effect.flatMap(steps.stop, () => handOver(started, argv, checked));

        const prepared = yield* prepare(cfg, opts, { steps, progress, plan, scheduled, pulled, close });
        if (prepared.kind === 'done') return prepared.record;
        const { from, previous, built } = prepared;

        const armed = (yield* safe.rollbackTarget()) !== null;
        const { applied, reloaded, templates, waited } = yield* deploying(cfg, configPath, opts, {
          steps,
          progress,
          plan,
          built,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.flatMap(rollBack(cfg, configPath, progress, previous, Cause.squash(cause), scheduled), (failed) =>
              Effect.fail(failed),
            ),
          ),
        );

        const left = reloaded.stuck;
        const result: Outcome = left.length ? 'failed' : waited.deferred.length ? 'deferred' : 'ok';
        const stuck = applied.conversions.filter((c) => !c.started);
        const conversionError = stuck.map((c) => `the ${c.disk} disk conversion did not start: ${c.why}`).join('; ');
        if (conversionError) yield* util.warn(conversionError);
        const error = left.length ? [conversionError, stuckError(left)].filter(Boolean).join('; ') : conversionError;
        const index = yield* codeIndex(cfg, steps);
        yield* depsAgain(cfg);
        const dependencies = yield* depsSvc.read(cfg);
        yield* steps.mark('dependencies', deps.line(dependencies), !dependencies.held.length);
        const rolledOut =
          built.length > 0 ||
          stackFiles.DEPLOYED.size > 0 ||
          reloaded.restarted.length > 0 ||
          reloaded.host.length > 0 ||
          waited.updated.length > 0;
        const out = yield* record(cfg, {
          scheduled,
          result,
          error,
          conversions: applied.conversions,
          commit_from: from,
          commit: yield* safeHead,
          agents_updated: waited.updated,
          agents_deferred: waited.deferred,
          ...(left.length ? { agents_stuck: left } : {}),
          chats_resumed: waited.resumed,
          companion_templates: templates,
          ...(index ? { code_index: index } : {}),
          ...(yield* ended(progress)),
        });
        // everything else is done and recorded; the failure's panel names the agents and how to restart each
        if (left.length) return yield* new Failed(stuckError(left));
        const tone: Tone = index?.tone === 'bad' ? 'warn' : 'ok';
        return yield* close(summaryLine((yield* util.now) - started, rolledOut, armed && rolledOut), out, tone);
      });

    const runUpdate = (
      cfg: Cluster,
      configPath: string,
      opts: UpdateOptions = {},
    ): Effect.Effect<UpdateRecord, unknown> =>
      Effect.gen(function* running() {
        yield* util.needRoot('agentctl update');
        const steps = w.makeSteps(!opts.verbose);
        if (!process.env[STARTED_ENV]) yield* steps.title(`agentctl ${(opts.argv ?? ['update']).join(' ')}`); // not again after a pull
        return yield* updateSteps(cfg, configPath, opts, steps).pipe(
          Effect.tapCause((cause) =>
            Effect.gen(function* failing() {
              const error = Cause.squash(cause);
              yield* steps.stop;
              if (steps.on) {
                yield* util.writeAtomic(logPath(cfg), `${OUT.log.join('\n')}\n`);
                if (yield* steps.failed(error, logPath(cfg))) shown.add(error as object);
              }
            }),
          ),
        );
      });

    return {
      shown,
      applyKey,
      unchanged,
      last,
      record,
      git,
      head,
      pull,
      inflight,
      resume,
      pendingAgents,
      waitForAgents,
      preview,
      depsAgain,
      guardPreview,
      rerun,
      startedAt,
      agentsLine: agentsOf,
      nextSteps,
      codeIndex,
      runUpdate,
    };
  }

  static layer = Layer.effect(
    UpdatesCommand,
    Effect.gen(function* making() {
      return UpdatesCommand.make({
        util: yield* Util,
        verified: yield* Verified,
        treehash: yield* Treehash,
        steps: yield* Steps,
        apply: yield* ApplyCommand,
        deploy: yield* StacksDeployService,
        health: yield* StacksHealthService,
        images: yield* StacksImagesService,
        pins: yield* StacksPinsService,
        renderSvc: yield* StacksRenderService,
        safe: yield* UpdatesSafeupdateService,
        reload: yield* UpdatesReloadService,
        rollout: yield* UpdatesRolloutService,
        overlay: yield* UpdatesOverlayService,
        records: yield* UpdatesRecordsService,
        host: yield* UpdatesHostService,
        index: yield* CodeIndexService,
        depsSvc: yield* DepsService,
        hostAgent: yield* HostAgentStateService,
        install: yield* SetupInstallService,
        storagegc: yield* SafeguardsStoragegcService,
        template: yield* CompanionsTemplateService,
        privileges: yield* PrivilegesService,
        makeSteps: (quiet) => Steps.make(quiet),
        shown: new WeakSet<object>(),
      });
    }),
  );
}
