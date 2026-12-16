// Merge template changes into companion checkouts only when clean and conflict-free; git runs as the checkout's owner,
// never root.
import { Context, Effect, Layer } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Cluster, CompanionCfg } from '@/core/config.ts';
import { isObject, stamp, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { render } from '@/features/stacks/index.ts';
import { CompanionsBuildService, type CompanionsBuild } from './build.service.ts';
import { CompanionsCheckoutService, type CompanionsCheckout } from './checkout.service.ts';
import type { CompanionsNoCheckout, CompanionsNotPlain } from './errors.ts';
import { CompanionsRunService, type CompanionsRun } from './run.service.ts';
import { CompanionsStateService, type CompanionsState } from './state.service.ts';
import type { Checkout } from './utils/checkout.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { shortSha } from '@agentlab/platform/utils/text';
import { BRANCH, took, type Result } from './utils/template.ts';

type TemplateFailure = Fails | CompanionsNotPlain | CompanionsNoCheckout;

export interface CompanionsTemplate {
  // one companion's update; result: up-to-date, merged, conflict, skipped, reverted or would-update
  updateOne(cfg: Cluster, comp: CompanionCfg, dry?: boolean): Effect.Effect<Result, TemplateFailure>;
  // the files under `paths` the checkout changed itself, since the template it last took (the seed when it never took
  // one); a string when its git can't be read
  ownChanges(cfg: Cluster, comp: CompanionCfg, paths: string[]): Effect.Effect<string[] | string, TemplateFailure>;
  updateAll(cfg: Cluster, plan: Plan): Effect.Effect<Record<string, Result>, Fails>;
}

export class CompanionsTemplateService extends Context.Service<CompanionsTemplateService, CompanionsTemplate>()(
  'agentlab/companions/CompanionsTemplateService',
) {
  static make(
    util: UtilApi,
    build: CompanionsBuild,
    checkouts: CompanionsCheckout,
    state: CompanionsState,
    running: CompanionsRun,
  ): CompanionsTemplate {
    const contains = (co: Checkout, rev: string): Effect.Effect<boolean, Fails> =>
      Effect.map(co.git(['merge-base', '--is-ancestor', rev, 'HEAD'], false), ([rc]) => rc === 0);

    // conflicted files whose template version already holds every change the checkout made since `base`
    const alreadyInTemplate = (
      co: Checkout,
      base: string,
      ours: string,
      files: string[],
    ): Effect.Effect<string[], Fails> =>
      Effect.acquireUseRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'agentlab-merge-'))),
        (tmp) =>
          Effect.gen(function* checking() {
            const found: string[] = [];
            for (const f of files) {
              const patch = (yield* co.git(['diff', '-U0', '--no-color', base, ours, '--', f], false))[1];
              const [rc, theirs] = yield* co.git(['show', `${BRANCH}:${f}`], false);
              if (!patch || rc) continue;
              const target = join(tmp, 'a', f);
              yield* Effect.sync(() => {
                mkdirSync(dirname(target), { recursive: true });
                writeFileSync(target, theirs + (theirs && !theirs.endsWith('\n') ? '\n' : ''));
                writeFileSync(join(tmp, 'patch'), `${patch}\n`);
              });
              // outside any repo, so nothing here runs the agent's code
              const check = yield* util.run(
                ['git', 'apply', '-R', '--check', '--unidiff-zero', '-p1', '--directory=a', 'patch'],
                { check: false, cwd: tmp },
              );
              if (check[0] === 0) found.push(f);
            }
            return found;
          }),
        (tmp) =>
          Effect.sync(() => {
            rmSync(tmp, { recursive: true, force: true });
          }),
      );

    // The move from the Python template to the TypeScript one. The companion image runs only TypeScript now, so the
    // checkout takes the template's tree whole (as a merge, its history kept) rather than stopping at a conflict; the
    // checkout's own Python changes since the template (frm..HEAD) are left for its agent to port, and nothing is
    // reverted, since the Python code could not run any more.
    const toTypeScript = (
      cfg: Cluster,
      comp: CompanionCfg,
      co: Checkout,
      path: string,
      result: Result,
      frm: string,
      tip: string,
    ): Effect.Effect<Result, Fails> =>
      Effect.gen(function* porting() {
        const pre = yield* co.rev('HEAD');
        const own = (yield* co.git(['diff', '--name-only', frm, pre], false))[1].split('\n').filter(Boolean);
        yield* co.git(['merge', '--no-ff', '--no-commit', '-s', 'ours', BRANCH]);
        yield* co.git(['read-tree', '-u', '--reset', tip]);
        yield* co.git([
          'commit',
          '--no-edit',
          '-m',
          `chore: agentlab template ${shortSha(frm)}..${shortSha(tip)}, in TypeScript`,
        ]);
        const moved = `moved to TypeScript as ${shortSha(yield* co.rev('HEAD'))}`;
        yield* util.say(`  ${comp.name}: ${moved}`);
        const port = own.length ? { files: own.join(', '), python_changes: `${shortSha(frm)}..${shortSha(pre)}` } : {};
        const left = own.length ? `; its own Python changes (${own.join(', ')}) are its agent's to port` : '';
        const since = yield* util.now;
        if (!(yield* running.restart(cfg, comp)))
          return { ...result, ...port, result: 'merged', detail: `${moved}; not running, nothing to restart${left}` };
        const why = yield* running.cameUp(cfg, comp, since);
        if (!why) return { ...result, ...port, result: 'merged', detail: `${moved}; restarted and running${left}` };
        yield* util.warn(`${comp.name}: did not start on the TypeScript template: ${why}; look at ${path}`);
        return {
          ...result,
          ...port,
          result: 'merged',
          detail: `${moved} but the companion failed to start: ${why}${left}`,
        };
      });

    // updateOne in a checkout its owner can reach (co.path: `path` itself, or a view of it)
    const update = (
      cfg: Cluster,
      comp: CompanionCfg,
      co: Checkout,
      path: string,
      out: Result,
      dry: boolean,
    ): Effect.Effect<Result, Fails> =>
      Effect.gen(function* updating() {
        const name = comp.name;
        if (dry) {
          const objects = yield* co.scratch('agentlab-objects-');
          const tree = yield* Effect.gen(function* snapshotting() {
            yield* objects.own;
            return yield* co.snapshotTree(objects.path);
          }).pipe(Effect.ensuring(objects.drop));
          const tip = (yield* co.rev(`refs/heads/${BRANCH}`)) || (yield* co.root());
          const behind = (yield* co.rev(`${tip}^{tree}`)) !== tree || !(yield* contains(co, tip));
          return {
            ...out,
            template_from: shortSha(tip),
            result: behind ? 'would-update' : 'up-to-date',
            detail: behind ? 'template changes to merge' : '',
          };
        }
        const began = yield* util.monotonic;
        if (yield* co.ensureBranch()) yield* util.say(`  ${name}: started its ${BRANCH} branch at the seed commit`);
        const tree = yield* co.snapshotTree();
        let tip = yield* co.rev(`refs/heads/${BRANCH}`);
        if ((yield* co.rev(`${tip}^{tree}`)) !== tree) {
          const version = yield* build.version();
          const [old, made] = yield* co.commitSnapshot(tree, version);
          tip = made;
          yield* util.say(`  ${name}: template snapshot ${shortSha(old)} -> ${shortSha(tip)}`);
        }
        const frm = (yield* co.git(['merge-base', 'HEAD', BRANCH], false))[1].trim() || tip;
        const result: Result = { ...out, template_from: shortSha(frm), template_to: shortSha(tip) };
        if (yield* contains(co, tip)) return { ...result, result: 'up-to-date' };
        if (yield* co.merging()) return { ...result, detail: 'a merge is in progress in the checkout' };
        if (!(yield* co.clean())) {
          return {
            ...result,
            detail: 'uncommitted changes in the checkout; merged on a later update once they are committed',
          };
        }
        if (!(yield* co.has('HEAD', 'package.json')) && (yield* co.has(tip, 'package.json')))
          return yield* toTypeScript(cfg, comp, co, path, result, frm, tip);
        const pre = yield* co.rev('HEAD');
        let [rc, text] = yield* co.git(
          [
            'merge',
            '--no-ff',
            '--no-edit',
            '-m',
            `chore: merge agentlab template ${shortSha(frm)}..${shortSha(tip)}`,
            BRANCH,
          ],
          false,
        );
        let kept: string[] = [];
        let conflicts: string[] = [];
        if (rc) {
          conflicts = (yield* co.git(['diff', '--name-only', '--diff-filter=U'], false))[1]
            .split(/\s+/)
            .filter(Boolean);
          kept = yield* alreadyInTemplate(co, frm, pre, conflicts);
          if (conflicts.length && kept.length === conflicts.length) {
            for (const f of kept) {
              yield* co.git(['checkout', '--theirs', '--', f]);
              yield* co.git(['add', '--', f]);
            }
            [rc, text] = yield* co.git(['commit', '--no-edit'], false);
          }
        }
        if (rc) {
          yield* co.git(['merge', '--abort'], false);
          if ((yield* co.rev('HEAD')) !== pre || !(yield* co.clean())) {
            yield* util.warn(
              `${name}: the checkout is not back at ${shortSha(pre)} after aborting the merge; look at ${path}`,
            );
          }
          const files = conflicts.join(', ') || text.slice(-200);
          return {
            ...result,
            result: 'conflict',
            detail: `template update needs merging (conflicts in: ${files})`,
            files,
          };
        }
        const merged = yield* co.rev('HEAD');
        if (kept.length) {
          yield* util.say(
            `  ${name}: kept the template version of ${kept.join(', ')} (it already had this checkout's changes)`,
          );
        }
        const since = yield* util.now;
        const merging = (yield* util.monotonic) - began;
        if (!(yield* running.restart(cfg, comp))) {
          return {
            ...result,
            result: 'merged',
            detail: `merged as ${shortSha(merged)}; not running, nothing to restart`,
          };
        }
        const restarted = yield* util.monotonic;
        const why = yield* running.cameUp(cfg, comp, since);
        const upAt = yield* util.monotonic;
        yield* util.say(
          `  ${name}: template merge took ${took(upAt - began)} (git ${took(merging)}, restart ${took(restarted - began - merging)}, up ${took(upAt - restarted)})`,
        );
        if (!why)
          return { ...result, result: 'merged', detail: `merged as ${shortSha(merged)}; restarted and running` };
        // Undo exactly the merge made above, never anything the agent committed since.
        if ((yield* co.rev('HEAD')) === merged && (yield* co.rev(`${merged}^1`)) === pre) {
          yield* co.git(['reset', '--hard', pre]);
          yield* running.restart(cfg, comp);
          return {
            ...result,
            result: 'reverted',
            detail: `template update reverted: companion failed to start: ${why}`,
          };
        }
        yield* util.warn(`${name}: failed to start after the template merge but HEAD moved since; left as it is`);
        return {
          ...result,
          result: 'merged',
          detail: `merged as ${shortSha(merged)} but the companion failed to start: ${why}`,
        };
      });

    const updateOne = (cfg: Cluster, comp: CompanionCfg, dry = false): Effect.Effect<Result, TemplateFailure> =>
      Effect.gen(function* updatingOne() {
        const path = render.companionCheckout(cfg, comp);
        const agentDir = render.agentOf(cfg, comp).path;
        const out: Result = { template_from: '', template_to: '', result: 'skipped', detail: '' };
        // refuses a symlinked checkout before anything is mounted
        const owner = yield* checkouts.open(path, null, agentDir).pipe(
          Effect.map((co) => ({ uid: co.uid })),
          Effect.catchTag('CompanionsNoCheckout', () => Effect.succeed<Result>({ ...out, detail: 'no checkout yet' })),
          Effect.catchTag('CompanionsNotPlain', (error) => Effect.succeed<Result>({ ...out, detail: error.message })),
        );
        if (!('uid' in owner)) return owner;
        const inside = yield* running.inside(cfg, comp, path);
        if (inside) return yield* update(cfg, comp, yield* checkouts.open(path, inside, agentDir), path, out, dry);
        return yield* checkouts.reachable(
          path,
          owner.uid,
          (where) =>
            Effect.gen(function* viewing() {
              const co = yield* checkouts.open(where);
              const why = yield* co.unreadable();
              return why ? { ...out, detail: why } : yield* update(cfg, comp, co, path, out, dry);
            }),
          agentDir,
        );
      });

    const ownChanges = (
      cfg: Cluster,
      comp: CompanionCfg,
      paths: string[],
    ): Effect.Effect<string[] | string, TemplateFailure> =>
      Effect.gen(function* changing() {
        const path = render.companionCheckout(cfg, comp);
        const agentDir = render.agentOf(cfg, comp).path;
        const changed = (co: Checkout): Effect.Effect<string[] | string, Fails> =>
          Effect.gen(function* diffing() {
            const why = co.inside ? '' : yield* co.unreadable();
            if (why) return why;
            const tip = yield* co.rev(`refs/heads/${BRANCH}`);
            const base = (tip && (yield* co.git(['merge-base', 'HEAD', tip], false))[1].trim()) || (yield* co.root());
            return (yield* co.git(['diff', '--name-only', base, 'HEAD', '--', ...paths]))[1]
              .split('\n')
              .filter(Boolean);
          });
        const owner = yield* checkouts.open(path, null, agentDir).pipe(
          Effect.map((co) => ({ uid: co.uid })),
          Effect.catchTag('CompanionsNoCheckout', () => Effect.succeed('no checkout yet')),
          Effect.catchTag('CompanionsNotPlain', (error) => Effect.succeed(error.message)),
        );
        if (typeof owner === 'string') return owner;
        const inside = yield* running.inside(cfg, comp, path);
        if (inside) return yield* changed(yield* checkouts.open(path, inside, agentDir));
        return yield* checkouts.reachable(
          path,
          owner.uid,
          (where) => Effect.flatMap(checkouts.open(where), changed),
          agentDir,
        );
      });

    const updateAll = (cfg: Cluster, plan: Plan): Effect.Effect<Record<string, Result>, Fails> =>
      Effect.gen(function* updatingAll() {
        const results: Record<string, Result> = {};
        if (!plan.dry) yield* state.foldRecords(cfg);
        const before = plan.dry ? {} : yield* state.records(cfg);
        // each companion's checkout and container are its own: they merge and restart side by side
        const failed = (error: unknown): Result => ({
          template_from: '',
          template_to: '',
          result: 'skipped',
          detail: `error: ${(error as Error).message}`.slice(-300),
        });
        const updated = yield* Effect.forEach(
          cfg.companions,
          (comp) =>
            updateOne(cfg, comp, plan.dry).pipe(
              Effect.catch((error) => Effect.succeed(failed(error))),
              Effect.catchDefect((defect) => Effect.succeed(failed(defect))),
            ),
          { concurrency: 'unbounded' },
        );
        for (const [i, comp] of cfg.companions.entries()) {
          const r = updated[i] as Result;
          results[comp.name] = r;
          if (plan.dry) {
            if (r.result === 'would-update')
              yield* plan.change(`merge the template into ${comp.name} (from ${r.template_from})`);
            continue;
          }
          if (r.result === 'conflict') {
            // once per template version: the agent owns the checkout, so it does the merge
            const prior = before[comp.name];
            let asked = isObject(prior) && typeof prior['asked_agent'] === 'string' ? prior['asked_agent'] : undefined;
            if (asked !== r.template_to && (yield* running.askAgent(cfg, comp, r.files || 'see git status')))
              asked = r.template_to;
            if (asked === r.template_to) {
              r.asked_agent = asked;
              r.detail += `; its agent was asked to merge it (${render.agentOf(cfg, comp).id})`;
            }
          }
          const port = r.result === 'merged' ? r.python_changes : undefined;
          if (port && r.files && (yield* running.askAgent(cfg, comp, r.files, port))) {
            r.asked_agent = r.template_to;
            r.detail += `; its agent was asked to port them (${render.agentOf(cfg, comp).id})`;
          }
          delete r.files;
          r.at = stamp();
          if (r.result !== 'up-to-date')
            yield* util.say(`  ${comp.name}: template ${r.result}${r.detail ? `: ${r.detail}` : ''}`);
        }
        if (!plan.dry) yield* state.save(cfg, results);
        return results;
      });

    return { updateOne, ownChanges, updateAll };
  }

  static layer: Layer.Layer<
    CompanionsTemplateService,
    never,
    Util | CompanionsBuildService | CompanionsCheckoutService | CompanionsStateService | CompanionsRunService
  > = Layer.effect(
    CompanionsTemplateService,
    Effect.gen(function* made() {
      return CompanionsTemplateService.of(
        CompanionsTemplateService.make(
          yield* Util,
          yield* CompanionsBuildService,
          yield* CompanionsCheckoutService,
          yield* CompanionsStateService,
          yield* CompanionsRunService,
        ),
      );
    }),
  );
}
