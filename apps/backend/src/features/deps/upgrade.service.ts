// The daily `deps-upgrade` job: our dependencies, Bun and the third-party pins in versions.json (the stacks' images,
// the agent image's base and tools) moved to their newest versions past the grace period, on every machine that runs
// agentlab (the repo itself is kept current by Dependabot). Every run starts from the deployed release plus the
// accepted overlay (the base) and checks a set here, capped: install, typecheck, then the tests the change can affect
// (scripts/ci/affected.ts), one app or package at a time, never a whole suite in one process. A red test is attributed
// before anything is held (machine.ts, attribute.ts): a failure that is not the upgrade's is a flake, recorded and
// shown once, and the upgrade is taken. What passes is kept as the accepted overlay the next `agentctl update` builds
// a release from (and rolls back when a service breaks). A held upgrade (held.json, with the check that failed and its
// lines) is tried again once the release moves on or a newer version appears. The run is a machine saved in run.json;
// a job started while another process moves the run joins it instead of starting another.
import { createHash } from 'node:crypto';
import { plural } from '@agentlab/core/text-rules';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { flakeWords } from '@agentlab/core/host';
import * as fs from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { firstError } from '@agentlab/platform/releases';
import { CHECKS, pinned, type DepsHold as Held } from '@agentlab/platform/releases/held';
import { errorText, shortSha } from '@agentlab/platform/utils/text';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import type { Ran, RunOptions } from '@/core/run.ts';
import { DepsRunFailed } from './errors.ts';
import { DepsTreeService } from './tree.service.ts';
import { attribute } from './utils/attribute.ts';
import { problems, whyFailed } from './utils/logs.ts';
import {
  begin,
  FINAL,
  MAX_ALONE,
  move,
  redJobs,
  RUN_MAX_MS,
  stateOf,
  type Failure,
  type Flake,
  type RunEvent,
  type RunSnapshot,
  type Verdict,
} from '@/features/deps/machine.ts';
import { buildCandidate, bunCandidate, imageCandidate, npmCandidate } from './utils/sources.ts';
import {
  type Advanced,
  baseTree,
  capped,
  CHECK_UNIT,
  checked,
  depsDetail,
  depsTitle,
  failureText,
  INSTALL_MS,
  INSTALL_UNIT,
  key,
  LEFTOVERS,
  named,
  outputTail,
  PINS,
  sandboxed,
  testName,
  type Candidate,
  type DepsEnv,
  type Outcome,
  type Report,
  why,
  WORK,
} from './utils/upgrade.ts';

type Failed = DepsRunFailed | FsError;

export interface DepsUpgrade {
  // Every upgrade there is past the base, minus the ones held at that very version on this very release.
  readonly candidates: (env: DepsEnv, held: Record<string, Held>, release: string) => Effect.Effect<Candidate[]>;
  // Moves the run on from where run.json left it until it ends: the release and its base, found, checked here,
  // attributed, bisected, taken. A job started while another process moves the run joins it.
  readonly upgrade: (env: DepsEnv) => Effect.Effect<Advanced, Failed>;
}

export class DepsUpgradeService extends Context.Service<DepsUpgradeService, DepsUpgrade>()(
  'agentlab/deps/DepsUpgradeService',
  {
    make: Effect.gen(function* make() {
      const host = yield* HostContext;
      const tree = yield* DepsTreeService;

      const sh = (cmd: readonly string[], opts?: RunOptions): Effect.Effect<Ran> =>
        Effect.promise(() => host.run(cmd, opts));
      const stepOf =
        (env: DepsEnv) =>
        (text: string): Effect.Effect<void> =>
          Effect.sync(() => {
            env.step?.(text);
          });
      // The end of a failed check's output in the job's log, a line to a step (a step is one line of it).
      const sayTail = (env: DepsEnv, heading: string, output: string): Effect.Effect<void> =>
        Effect.gen(function* saying() {
          const step = stepOf(env);
          yield* step(heading);
          for (const line of outputTail(output)) yield* step(`| ${line}`);
        });
      const warn = (text: string): Effect.Effect<void> =>
        Effect.sync(() => {
          host.log.warn(text);
        });

      // A lookup's answer; one that fails is logged and is no candidate.
      const lookup = <A>(label: string, found: Effect.Effect<A, unknown>): Effect.Effect<A | undefined> =>
        found.pipe(Effect.catch((error) => warn(`deps: ${label}: ${String(error)}`).pipe(Effect.as(undefined))));
      const asked = <A>(call: () => Promise<A>): Effect.Effect<A, unknown> =>
        Effect.tryPromise({ try: call, catch: (error) => error });

      const candidates: DepsUpgrade['candidates'] = (env, held, release) =>
        Effect.gen(function* finding() {
          const root = baseTree(env);
          const out: Candidate[] = [];
          const offer = (c: Candidate): void => {
            const h = held[key(c)];
            if (h?.version !== c.to || h.release !== release) out.push(c);
          };
          for (const [name, from] of pinned(root)) {
            const to = yield* lookup(
              name,
              asked(() => npmCandidate(env.sources, name, from)),
            );
            if (to) offer({ kind: 'npm', name, from, to });
          }
          const bun = yield* lookup(
            'bun',
            Effect.gen(function* looking() {
              const from = yield* tree.bunVersionOf(root);
              const to = yield* asked(() => bunCandidate(env.sources, from));
              return to ? { from, to } : undefined;
            }),
          );
          if (bun) offer({ kind: 'bun', name: 'bun', ...bun });
          const pins = yield* tree.versionsOf(root);
          const lookups: [Candidate['kind'], Record<string, string>, typeof imageCandidate][] = [
            ['image', pins.images, imageCandidate],
            ['build', pins.builds, buildCandidate],
          ];
          for (const [kind, table, find] of lookups) {
            for (const [name, from] of Object.entries(table)) {
              const to = yield* lookup(
                name,
                asked(() => find(env.sources, name, from)),
              );
              if (to) offer({ kind, name, from, to });
            }
          }
          return out;
        });

      // A candidate Bun, downloaded from its GitHub release, its checksum list's signature checked with the release key the
      // repo ships, then its zip's checksum; unpacked beside the others. Fails with why it can't be used.
      const fetchBun = (env: DepsEnv, version: string): Effect.Effect<string, Failed> =>
        Effect.gen(function* fetching() {
          const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
          const dest = join(env.dir, 'bun', version);
          const binary = join(dest, `bun-linux-${arch}`, 'bun');
          if (existsSync(binary)) return binary;
          const releaseKey = join(env.release, 'cli', 'bun-release-key.asc');
          if (!existsSync(releaseKey))
            return yield* new DepsRunFailed({ why: 'no Bun release key in the release (cli/bun-release-key.asc)' });
          const base = `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
          const zip = `bun-linux-${arch}.zip`;
          const tmp = join(env.dir, 'bun', `.${version}.download`);
          yield* fs.rm(tmp, { recursive: true, force: true });
          yield* fs.mkdir(tmp, { recursive: true });
          const unreadable = (cause: unknown): DepsRunFailed => new DepsRunFailed({ why: errorText(cause) });
          // the .asc is the checksum list signed in clear text: the sums are read from what gpg verified, never a loose copy
          for (const name of [zip, 'SHASUMS256.txt.asc']) {
            const res = yield* Effect.tryPromise({
              try: () => env.sources.fetch(`${base}/${name}`),
              catch: unreadable,
            });
            if (!res.ok) return yield* new DepsRunFailed({ why: `${name}: ${res.status}` });
            const bytes = yield* Effect.tryPromise({ try: () => res.arrayBuffer(), catch: unreadable });
            yield* fs.writeFile(join(tmp, name), new Uint8Array(bytes));
          }
          const gnupg = join(tmp, 'gnupg');
          yield* fs.mkdir(gnupg, { mode: 0o700 });
          const imported = yield* sh(['gpg', '--homedir', gnupg, '--batch', '--import', releaseKey]);
          if (imported.code !== 0)
            return yield* new DepsRunFailed({ why: `gpg could not read the release key: ${imported.out.slice(-200)}` });
          const verified = yield* sh([
            'gpg',
            '--homedir',
            gnupg,
            '--batch',
            '--output',
            join(tmp, 'SHASUMS256.txt'),
            '--decrypt',
            join(tmp, 'SHASUMS256.txt.asc'),
          ]);
          if (verified.code !== 0)
            return yield* new DepsRunFailed({
              why: `the checksum list's signature does not verify: ${verified.out.slice(-200)}`,
            });
          const sums = readFileSync(join(tmp, 'SHASUMS256.txt'), 'utf8');
          const want = sums
            .split('\n')
            .find((l) => l.trim().endsWith(zip))
            ?.split(/\s+/)[0];
          const got = createHash('sha256')
            .update(readFileSync(join(tmp, zip)))
            .digest('hex');
          if (!want || want !== got) return yield* new DepsRunFailed({ why: `${zip}: checksum mismatch` });
          const unpacked = yield* sh(['unzip', '-o', '-q', join(tmp, zip), '-d', tmp]);
          if (unpacked.code !== 0) return yield* new DepsRunFailed({ why: `unzip: ${unpacked.out.slice(-200)}` });
          yield* fs.rm(dest, { recursive: true, force: true });
          yield* fs.mkdir(dirname(dest), { recursive: true });
          yield* fs.rename(tmp, dest);
          return binary;
        });

      // The test runs for what the set can affect: the folders the copy's own scripts/ci/affected.ts picks, reading its
      // dependency files against the base's (every folder with tests when it can't say), each cut into its features.
      const affectedTests = (env: DepsEnv, scratch: string): Effect.Effect<string[]> =>
        Effect.gen(function* affecting() {
          const script = join(scratch, 'scripts', 'ci', 'affected.ts');
          const ran = yield* sh([env.bun, script, '--deps-dirs', baseTree(env), scratch], { cwd: scratch });
          const picked = /^\s*tests=(.*)$/m.exec(ran.out)?.[1]?.trim();
          if (ran.code !== 0 || picked === undefined) {
            yield* warn(`deps: the tests the change affects could not be read, so all run: ${why(ran)}`);
            return yield* tree.testUnits(scratch, yield* tree.testFolders(scratch));
          }
          if (picked === 'all') return yield* tree.testUnits(scratch, yield* tree.testFolders(scratch));
          const dirs: string[] = [];
          for (const d of picked.split(' ')) if (d && (yield* tree.hasTests(scratch, d))) dirs.push(d);
          return yield* tree.testUnits(scratch, dirs);
        });

      // Each folder's tests in a sandboxed unit of its own, one after another: which passed, and why the red ones failed.
      const runTests = (
        env: DepsEnv,
        where: string,
        bun: string,
        folders: readonly string[],
        doing = 'Running',
        logTail = true,
      ): Effect.Effect<Failure, FsError> =>
        Effect.gen(function* testing() {
          const step = stepOf(env);
          const valkey = env.valkey && existsSync(env.valkey) ? env.valkey : '';
          const jobs: Failure['jobs'] = [];
          const logs: string[] = [];
          for (const [i, folder] of folders.entries()) {
            yield* step(`${doing} ${folder} (${i + 1} of ${folders.length})`);
            const root = yield* tree.sandboxRoot(env);
            const cache = yield* tree.cacheDir(env);
            // `./`: Bun reads a bare name as a filter, so `scripts` would also run another app's tests
            const ran = yield* sh(
              sandboxed(root, where, bun, '.', ['test', '--timeout', '30000', `./${folder}`], valkey, cache),
              { cwd: where, timeoutMs: 960_000 },
            );
            jobs.push({ name: testName(folder), ok: ran.code === 0 });
            if (ran.code === 0) continue;
            logs.push(`${testName(folder)}:\n${whyFailed(ran.out) || why(ran)}`);
            if (logTail) yield* sayTail(env, `${testName(folder)} failed, the end of its output:`, ran.out);
          }
          return { log: logs.join('\n\n'), jobs };
        });

      // The base installed once a run, for the tests run on it alone; undefined when it is, else why it can't be.
      const installBase = (env: DepsEnv): Effect.Effect<string | undefined, FsError> =>
        Effect.gen(function* installing() {
          const base = baseTree(env);
          if (existsSync(join(base, 'node_modules'))) return undefined;
          const ran = yield* sh(capped([env.bun, 'install', '--frozen-lockfile']), {
            cwd: base,
            timeoutMs: INSTALL_MS + MINUTE_MS,
            env: { BUN_INSTALL_CACHE_DIR: yield* tree.cacheDir(env) },
          });
          if (ran.code !== 0) {
            yield* fs.rm(join(base, 'node_modules'), { recursive: true, force: true });
            return why(ran);
          }
          return undefined;
        });

      // The tests the set can affect; a red one already red on the base this run is the base's at once, any other is run
      // again on the set and on the base alone (attribute.ts) before it can hold the set back.
      const testSet = (
        env: DepsEnv,
        scratch: string,
        bun: string,
        folders: readonly string[],
        baseRed: readonly string[],
      ): Effect.Effect<Verdict, FsError> =>
        Effect.gen(function* testingSet() {
          const step = stepOf(env);
          const first = yield* runTests(env, scratch, bun, folders);
          const red = redJobs(first.jobs);
          const known: Flake[] = red.filter((j) => baseRed.includes(j)).map((job) => ({ job, kind: 'base', log: '' }));
          const again = folders.filter((f) => red.includes(testName(f)) && !baseRed.includes(testName(f)));
          if (!again.length) return { upgrade: [], log: '', flakes: known, baseRed: [] };
          yield* step(`${again.map(testName).join(', ')} failed: running again with and without the upgrade`);
          const rerun = yield* runTests(env, scratch, bun, again, 'Running again with the upgrade:', false);
          const notInstalled = yield* installBase(env);
          const control: Failure = notInstalled
            ? { log: `the base could not be installed: ${notInstalled}`, jobs: [] }
            : yield* runTests(env, baseTree(env), env.bun, again, 'Running again without the upgrade:');
          const verdict = attribute(
            { ...first, jobs: first.jobs.filter((j) => again.map(testName).includes(j.name)) },
            rerun,
            control,
          );
          return { ...verdict, flakes: [...known, ...verdict.flakes] };
        });

      // The scratch copy with `set` applied, checked: installed (with network, capped) and typechecked in the sandbox when
      // the workspace's packages or Bun moved, then the tests it can affect. A failed check says which and how it ended; the
      // tests end in a verdict on whose failure each red one is.
      const tryOut = (
        env: DepsEnv,
        set: readonly Candidate[],
        baseRed: readonly string[] = [],
      ): Effect.Effect<Outcome, FsError> =>
        Effect.gen(function* trying() {
          const bunUp = set.find((c) => c.kind === 'bun');
          let bun = env.bun;
          if (bunUp) {
            const fetched = yield* fetchBun(env, bunUp.to).pipe(
              Effect.map((path) => ({ path })),
              Effect.catch((error) => Effect.succeed({ failed: `Error: ${failureText(error)}` })),
            );
            if ('failed' in fetched) return { ok: false, check: 'download', log: fetched.failed };
            bun = fetched.path;
          }
          const scratch = yield* tree.prepare(env, set);
          const folders = yield* affectedTests(env, scratch);
          if (!set.some(checked) && !folders.length)
            return { ok: true, verdict: { upgrade: [], log: '', flakes: [], baseRed: [] } };
          const install = yield* sh(capped([bun, 'install']), {
            cwd: scratch,
            timeoutMs: INSTALL_MS + MINUTE_MS,
            env: { BUN_INSTALL_CACHE_DIR: yield* tree.cacheDir(env) },
          });
          if (install.code !== 0) return { ok: false, check: 'install', log: why(install) };
          if (set.some(checked)) {
            const root = yield* tree.sandboxRoot(env);
            const typed = yield* sh(sandboxed(root, scratch, bun, '.', ['run', 'typecheck']), {
              cwd: scratch,
              timeoutMs: 960_000,
            });
            if (typed.code !== 0) {
              const found = problems(typed.out);
              const said = found.length
                ? `${plural(found.length, 'code change')} needed:\n${found.slice(0, 20).join('\n')}\n\n`
                : '';
              return { ok: false, check: 'typecheck', log: `${said}${why(typed)}` };
            }
          }
          return { ok: true, verdict: yield* testSet(env, scratch, bun, folders, baseRed) };
        });

      // A run that ended: its holds into held.json, what it took cleared from it, status.json (the hub's one card for the
      // run) and one event written.
      const finish = (env: DepsEnv, snapshot: RunSnapshot, at: number): Effect.Effect<Report, FsError> =>
        Effect.gen(function* finishing() {
          const c = snapshot.context;
          const state = stateOf(snapshot);
          const held = yield* tree.readHeld(env);
          for (const h of c.held) {
            held[key(h.candidate)] = {
              version: h.candidate.to,
              check: h.check,
              log: h.log,
              at,
              checks: CHECKS,
              release: c.release,
            };
          }
          const report: Report = {
            upgraded: state === 'done' ? c.passed : [],
            held: c.held.map((h) => ({ ...h.candidate, check: h.check })),
            deferred: c.deferred,
            flakes: c.flakes,
          };
          for (const u of report.upgraded) delete held[key(u)];
          yield* tree.writeHeld(env, held);
          yield* tree.writeStatus(env, {
            at,
            state,
            release: c.release,
            upgraded: report.upgraded,
            held: c.held.map((h) => ({ ...h.candidate, check: h.check, why: firstError(h.check, h.log) })),
            deferred: report.deferred,
            flakes: report.flakes.map((f) => ({ job: f.job, kind: f.kind })),
            notes: c.notes,
            heldTotal: Object.keys(held).length,
            ...(c.error ? { error: c.error } : {}),
          });
          yield* tree.clear(env, WORK);
          yield* tree.clearRun(env);
          yield* Effect.sync(() => {
            if (state !== 'done') host.events.record('deps', 'Dependency run failed', c.error, false);
            else host.events.record('deps', depsTitle(report), depsDetail(report, c.notes), true);
          });
          return report;
        });

      // The base: the deployed release's tree with this install's pins and the accepted overlay applied by the release's
      // own overlay.ts (the launcher's, so a run tries exactly what a release would build), the commit's own files kept in
      // BASE.
      const buildBase = (env: DepsEnv): Effect.Effect<void, Failed> =>
        Effect.gen(function* building() {
          const root = baseTree(env);
          yield* tree.checkoutRelease(env.release, root);
          const overlay = join(env.dir, 'overlay');
          if (!existsSync(join(overlay, 'overlay.json')) && !existsSync(join(env.dir, PINS))) return;
          const script = join(env.release, 'apps', 'agentctl', 'launcher', 'overlay.ts');
          const ran = yield* sh([env.bun, script, root, overlay]);
          if (ran.code !== 0)
            return yield* new DepsRunFailed({
              why: `the accepted upgrades could not be applied to the release: ${why(ran)}`,
            });
          yield* Effect.sync(() => {
            for (const l of ran.out.split('\n').filter((x) => x.includes('deps:'))) host.log.info(l.trim());
          });
        });

      // The run saved in run.json, when there is one to carry on; one that can't be read starts over.
      const savedRun = (env: DepsEnv): Effect.Effect<RunSnapshot | undefined> =>
        Effect.gen(function* resuming() {
          const saved = yield* tree.readRun(env);
          if (saved === undefined) return undefined;
          const restored = yield* tree.restoreRun(saved).pipe(
            Effect.map((snapshot) => ({ snapshot })),
            Effect.catch((error) => warn(`deps: ${error.message}: starting over`).pipe(Effect.as(undefined))),
          );
          if (!restored) return undefined;
          return FINAL.includes(stateOf(restored.snapshot)) ? undefined : restored.snapshot;
        });

      const advance = (env: DepsEnv, from: RunSnapshot): Effect.Effect<Advanced, Failed> =>
        Effect.gen(function* advancing() {
          const now = env.now ?? Date.now;
          const step = stepOf(env);
          let snapshot = from;
          const send = (event: RunEvent): Effect.Effect<void, FsError> =>
            Effect.suspend(() => {
              snapshot = move(snapshot, event);
              return tree.saveRun(env, snapshot);
            });
          for (;;) {
            const c = snapshot.context;
            switch (stateOf(snapshot)) {
              case 'finding': {
                yield* step('Copying the deployed release and applying the accepted upgrades to it');
                const started = yield* Effect.gen(function* starting() {
                  const commit = yield* tree.releaseCommit(env.release);
                  yield* buildBase(env);
                  return { release: commit };
                }).pipe(Effect.catch((error) => Effect.succeed({ reason: failureText(error) })));
                if ('reason' in started) {
                  yield* send({ type: 'unreachable', reason: started.reason });
                  break;
                }
                const { release } = started;
                yield* step(`Looking for newer versions (at least 7 days old) on release ${shortSha(release)}`);
                const all = yield* candidates(env, yield* tree.readHeld(env), release);
                yield* step(all.length ? `Found ${all.length}: ${named(all)}` : 'Nothing newer to try');
                yield* send({ type: 'found', release, candidates: all });
                break;
              }
              case 'checking': {
                if (now() - c.startedAt >= RUN_MAX_MS) {
                  yield* send({ type: 'deadline', reason: `the run reached its ${RUN_MAX_MS / 3600_000} h` });
                  break;
                }
                yield* step(
                  c.phase === 'together'
                    ? `Checking ${named(c.trying)} together on this machine: install, typecheck and the tests it affects`
                    : `Trying ${named(c.alone ? [c.alone] : [])} alone (${c.tries} of at most ${MAX_ALONE})`,
                );
                // the base went missing (a cleanup): built again from the release
                if (!(yield* tree.exists(baseTree(env)))) yield* buildBase(env);
                const outcome = yield* tryOut(env, c.trying, c.baseRed);
                if (!outcome.ok) {
                  yield* sayTail(env, `It failed the ${outcome.check} check, the end of its output:`, outcome.log);
                  yield* send({ type: 'check_failed', check: outcome.check, log: outcome.log });
                  break;
                }
                const { verdict } = outcome;
                if (verdict.upgrade.length)
                  yield* step(`${verdict.upgrade.join(', ')} failed with the upgrade twice and passed without it`);
                else if (verdict.flakes.length) {
                  yield* step(`Not the upgrade's: ${flakeWords(verdict.flakes).join('; ')}`);
                }
                if (!verdict.upgrade.length)
                  yield* tree.copyDepFiles(join(env.dir, 'scratch'), join(env.dir, 'passing'));
                yield* send({ type: 'checked', verdict });
                break;
              }
              case 'accepting': {
                // the base went missing (a cleanup) after a crash here: built again from the release
                if (!(yield* tree.exists(baseTree(env)))) yield* buildBase(env);
                yield* tree.accept(env, join(env.dir, 'passing'));
                yield* step(`Taken, for the next update to roll out: ${named(c.passed)}`);
                yield* send({ type: 'accepted' });
                break;
              }
              case 'done':
                return { report: yield* finish(env, snapshot, now()) };
              case 'failed':
                yield* finish(env, snapshot, now());
                return yield* new DepsRunFailed({ why: c.error });
              case 'bisecting':
                return yield* new DepsRunFailed({ why: 'a dependency run rests in bisecting' }); // it always moves on at once
            }
          }
        });

      return {
        candidates,
        upgrade: (env) =>
          Effect.gen(function* upgrading() {
            yield* fs.mkdir(env.dir, { recursive: true });
            const now = env.now ?? Date.now;
            const release = yield* tree.lock(env);
            if (!release) return { joined: 'another process moving the run now' } as const;
            return yield* Effect.gen(function* moving() {
              // a cancelled or killed job's checks outlive it (only `systemd-run --wait` dies): stop them before this one starts
              yield* sh(['systemctl', 'stop', `${CHECK_UNIT}.service`, `${INSTALL_UNIT}.scope`]);
              const saved = yield* savedRun(env);
              if (!saved) yield* tree.clear(env, LEFTOVERS);
              return yield* advance(env, saved ?? begin(now()));
            }).pipe(Effect.ensuring(Effect.ignore(release)));
          }),
      };
    }),
  },
) {
  static readonly layer: Layer.Layer<DepsUpgradeService, never, HostContext> = Layer.effect(this, this.make).pipe(
    Layer.provide(DepsTreeService.layer),
  );
}
