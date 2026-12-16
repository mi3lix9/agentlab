// The host's side: changed secret files applied where they are used, by secrets-map.json's rules (and the extra
// secrets' narrow ones).
import { basename, dirname, join, sep } from 'node:path';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { CheckFailed, whyOf } from '@/core/errors.ts';
import { containersOf } from '@/features/stacks/index.ts';
import { SecretApplyFailed } from './errors.ts';
import { SecretsFingerprintsService } from './fingerprints.service.ts';
import { SecretsInstallService } from './install.service.ts';
import {
  changes,
  detailOf,
  done,
  fill,
  homesOf,
  match,
  readMap,
  restartableContainers,
  RULE_KINDS,
  stackContainers,
  type Result,
  type Rule,
  type SecretsMap,
  type SecretsState,
  withAgent,
} from './utils/apply.ts';

type Step = (name: string, target: string) => Effect.Effect<Result, SecretApplyFailed>;

export interface SecretsApplier {
  // {relative path: sha256} of every file under root, hidden entries and .tmp files left out
  readonly fingerprints: (root: string) => Effect.Effect<Record<string, string>, SecretApplyFailed>;
  readonly apply: (name: string, rule: Rule, names?: Record<string, string>) => Effect.Effect<Result>;
  readonly checkExtra: (state: SecretsState) => Effect.Effect<void, CheckFailed>;
  readonly check: (state: SecretsState) => Effect.Effect<void, CheckFailed>;
}

const failed = (cause: unknown): SecretApplyFailed => new SecretApplyFailed({ why: whyOf(cause) });
const checked = (error: SecretApplyFailed): CheckFailed => new CheckFailed({ check: 'secrets', why: error.why });
// a failed rule is reported as its result, and the rest run
const reported = (error: SecretApplyFailed): Effect.Effect<Result> => Effect.succeed(done(false, error.message));

export class SecretsApplierService extends Context.Service<SecretsApplierService, SecretsApplier>()(
  'agentlab/secrets/SecretsApplierService',
  {
    make: Effect.gen(function* make() {
      const host = yield* HostContext;
      const prints = yield* SecretsFingerprintsService;
      const files = yield* SecretsInstallService;
      const read = <A>(work: () => A): Effect.Effect<A, SecretApplyFailed> => Effect.try({ try: work, catch: failed });
      const run = (cmd: readonly string[]) => Effect.tryPromise({ try: () => host.run(cmd), catch: failed });
      const note = (
        kind: string,
        title: string,
        detail?: string,
        ok?: boolean,
      ): Effect.Effect<void, SecretApplyFailed> =>
        read(() => {
          host.events.record(kind, title, detail, ok);
        });

      const copy: Step = (name, dst) =>
        Effect.gen(function* copying() {
          if (dst.includes('{')) return done(false, `no place to install it (${dst})`);
          if (!(yield* files.present(dirname(dst))))
            return done(false, `${dirname(dst)} missing (agent disk not mounted?)`);
          const homes = yield* read(() => homesOf(host.cluster()));
          yield* files.install(join(host.paths.secrets, name), dst, homes);
          return done(true, `installed for the agent (${basename(dst)})`);
        });

      const restart: Step = (_name, target) =>
        Effect.gen(function* restarting() {
          const stack = `agentlab-${target}`;
          const names = stackContainers(yield* read(() => containersOf(host.store)?.items ?? []), stack);
          // not created yet (a new companion waiting for its setup): it reads the secret when it starts
          if (!names.length) return done(true, `applies when ${stack} starts`);
          const { code, out } = yield* run(['docker', 'restart', ...names]);
          return code === 0
            ? done(true, `restarted ${stack}`)
            : done(false, `restarting ${stack} failed: ${out.slice(-200)}`);
        });

      // a deploy takes minutes: a job of its own, followed on the hub's Jobs list
      const redeploy: Step = (_name, target) =>
        Effect.gen(function* redeploying() {
          const ref = yield* Effect.tryPromise({
            try: () => host.enqueue.manage({ op: 'stack.deploy', stack: `agentlab-${target}` }, 'secrets'),
            catch: failed,
          });
          return done(true, `recreating agentlab-${target} (job ${ref.id})`);
        });

      const steps: Record<(typeof RULE_KINDS)[number], Step> = { copy, restart, redeploy };

      const apply = (name: string, rule: Rule, names: Record<string, string> = {}): Effect.Effect<Result> => {
        const kind = RULE_KINDS.find((k) => k in rule);
        if (!kind) return Effect.succeed(done(false, `unknown rule ${JSON.stringify(rule)}`));
        return steps[kind](name, fill(String(rule[kind]), names)).pipe(Effect.catch(reported));
      };

      // check() for [hub] extra_secrets: its map lives outside agentlab, so only narrow restart/copy rules.
      const checkExtra = (state: SecretsState): Effect.Effect<void, SecretApplyFailed> =>
        Effect.gen(function* checkingExtra() {
          const extra = yield* read(() => host.cluster().hub.extra_secrets);
          const folder = extra.folder;
          if (!folder || !(yield* files.present(folder))) {
            delete state.extra_secrets;
            return;
          }
          let rules: SecretsMap = {};
          if (extra.map) {
            const path = extra.map;
            rules = yield* read(() => readMap(path)).pipe(
              Effect.catch((error) =>
                Effect.as(note('secret', 'extra secrets map unreadable', error.why, false), {} as SecretsMap),
              ),
            );
          }
          const restartExtra: Step = (_name, prefix) =>
            Effect.gen(function* restartingExtra() {
              const names = restartableContainers(yield* read(() => containersOf(host.store)?.items ?? []), prefix);
              if (!prefix || !names.length) return done(false, `no container ${prefix}* the hub may restart`);
              const { code, out } = yield* run(['docker', 'restart', ...names]);
              return code === 0 ? done(true, `restarted ${names.join(', ')}`) : done(false, out.slice(-200));
            });
          const copyExtra: Step = (name, dst) =>
            Effect.gen(function* copyingExtra() {
              const homes = yield* files.agentHomes(yield* read(() => host.cluster().agents));
              const real = yield* files.realish(dst);
              if (!homes.some((h) => real.startsWith(h + sep)))
                return done(false, `${dst} is not inside an agent's home`);
              if (!(yield* files.present(dirname(real)))) return done(false, `${dirname(dst)} missing`);
              yield* files.install(join(folder, name), real, homes);
              return done(true, `installed for the agent (${basename(real)})`);
            });
          const allowed: Record<string, Step> = { restart: restartExtra, copy: copyExtra };
          const current = yield* prints.of(folder);
          const [changed, removed] = changes(state.extra_secrets ?? {}, current);
          for (const [name, what] of changed) {
            const results: Result[] = [];
            for (const rule of rules[name]?.apply ?? []) {
              const kind = Object.keys(allowed).find((k) => k in rule);
              const step = kind ? allowed[kind] : undefined;
              if (!kind || !step) {
                results.push(done(false, `rule ${JSON.stringify(rule)} is not allowed for extra secrets`));
                continue;
              }
              results.push(yield* step(name, String(rule[kind])).pipe(Effect.catch(reported)));
            }
            const ok = results.every(([g]) => g);
            yield* note(
              'secret',
              `extra/${name} ${what}`,
              detailOf(results) || 'nothing to apply (read when used)',
              ok,
            );
          }
          for (const name of removed) yield* note('secret', `extra/${name} removed`);
          state.extra_secrets = current;
        });

      const check = (state: SecretsState): Effect.Effect<void, SecretApplyFailed> =>
        Effect.gen(function* checking() {
          const rules = yield* read(() => readMap(host.secretsMap)).pipe(
            Effect.catch((error) =>
              Effect.as(note('secret', 'secrets-map.json unreadable', error.why, false), undefined),
            ),
          );
          if (rules === undefined) return;
          const current = yield* prints.of(host.paths.secrets);
          const [changed, removed] = changes(state.secrets ?? {}, current);
          for (const [name, what] of changed) {
            const [entry, found] = match(rules, name);
            const names = yield* read(() => withAgent(found, host.cluster()));
            const results: Result[] = [];
            for (const rule of entry?.apply ?? []) results.push(yield* apply(name, rule, names));
            const ok = results.every(([g]) => g);
            yield* note('secret', `${name} ${what}`, detailOf(results) || 'nothing to apply (read when used)', ok);
          }
          for (const name of removed) yield* note('secret', `${name} removed`);
          state.secrets = current;
          yield* checkExtra(state);
        });

      return {
        fingerprints: prints.of,
        apply,
        checkExtra: (state) => checkExtra(state).pipe(Effect.mapError(checked)),
        check: (state) => check(state).pipe(Effect.mapError(checked), wide('host.secrets.check')),
      };
    }),
  },
) {
  static readonly layer: Layer.Layer<SecretsApplierService, never, HostContext> = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(SecretsFingerprintsService.layer, SecretsInstallService.layer)),
  );
}
