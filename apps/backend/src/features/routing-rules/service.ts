// What a companion's owner chose for where its notices go, its routing rules and its instructions: checked as the
// companion checks them, kept in its config.db. Each companion is its data folder.
import { Context, Effect, Layer } from 'effect';
import { Refused } from './errors.ts';
import { RoutingRulesRepository, type Json, type LegacyFeature, type LegacySetting } from './repository.ts';
import { instructionsRefusal, moved, noticeRefusal, routingOf, ruleToSave, type Routing } from './utils/policy.ts';

export interface RoutingRulesApi {
  readonly routing: (dir: string, apps: readonly string[]) => Routing;
  // adds a rule at the end, or replaces the one with raw's id; refused with why when the policy refuses it; its id
  readonly saveRule: (dir: string, apps: readonly string[], raw: Json, by: string) => Effect.Effect<string, Refused>;
  readonly deleteRule: (dir: string, id: string) => Effect.Effect<void>;
  // one place up (step -1) or down (+1)
  readonly moveRule: (dir: string, id: string, step: number) => Effect.Effect<void, Refused>;
  // one kind of notice to `dest`: 'origin' (where the work started), 'home' or one of its apps
  readonly setNotice: (
    dir: string,
    apps: readonly string[],
    display: string,
    kind: string,
    dest: string,
    by: string,
  ) => Effect.Effect<void, Refused>;
  // {'companion' and each of its apps: the owner's instructions} ('' where none are set)
  readonly instructions: (dir: string, apps: readonly string[]) => Record<string, string>;
  readonly setInstructions: (
    dir: string,
    apps: readonly string[],
    display: string,
    scope: string,
    text: string,
    by: string,
  ) => Effect.Effect<void, Refused>;
  readonly legacySettings: (dir: string) => LegacySetting[] | null;
  readonly dropLegacySettings: (dir: string) => void;
  readonly legacyFeatures: (dir: string) => LegacyFeature[] | null;
  readonly dropLegacyFeatures: (dir: string) => void;
  readonly upgrade: (dir: string) => boolean;
}

const refuse = (message: string): Effect.Effect<never, Refused> => Effect.fail(new Refused({ message }));

export class RoutingRulesService extends Context.Service<RoutingRulesService, RoutingRulesApi>()(
  'agentlab/routing-rules/RoutingRulesService',
  {
    make: Effect.gen(function* make() {
      const repo = yield* RoutingRulesRepository;
      return {
        routing: (dir, apps) => routingOf(repo.notices(dir), repo.rules(dir), apps),
        saveRule: (dir, apps, raw, by) =>
          Effect.suspend(() => {
            const checked = ruleToSave(repo.rules(dir), raw, apps);
            if (typeof checked === 'string') return refuse(checked);
            if (checked.isNew) repo.addRule(dir, checked.row, by);
            else repo.replaceRule(dir, checked.row, by);
            return Effect.succeed(checked.row.id);
          }),
        deleteRule: (dir, id) =>
          Effect.sync(() => {
            repo.deleteRule(dir, id);
          }),
        moveRule: (dir, id, step) =>
          Effect.suspend(() => {
            const ids = moved(
              repo.rules(dir).map((r) => r.id),
              id,
              step,
            );
            if (!ids) return refuse('That rule is gone.');
            repo.order(dir, ids);
            return Effect.void;
          }),
        setNotice: (dir, apps, display, kind, dest, by) =>
          Effect.suspend(() => {
            const why = noticeRefusal(apps, display, kind, dest);
            if (why) return refuse(why);
            repo.setNotice(dir, kind, dest, by);
            return Effect.void;
          }),
        instructions: (dir, apps) => {
          const stored = repo.instructions(dir);
          return Object.fromEntries(['companion', ...apps].map((scope) => [scope, stored[scope] ?? '']));
        },
        setInstructions: (dir, apps, display, scope, text, by) =>
          Effect.suspend(() => {
            const why = instructionsRefusal(apps, display, scope, text);
            if (why) return refuse(why);
            repo.setInstructions(dir, scope, text.trim(), by);
            return Effect.void;
          }),
        legacySettings: repo.legacySettings,
        dropLegacySettings: repo.dropLegacySettings,
        legacyFeatures: repo.legacyFeatures,
        dropLegacyFeatures: repo.dropLegacyFeatures,
        upgrade: repo.upgrade,
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RoutingRulesRepository.layer));
}
