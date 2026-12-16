// Gateway rules (Zero Trust → Traffic policies) that fit agentlab into an account that already has its own setup; the
// rules themselves are planned in utils/gateway.ts.
import { Context, Effect, Layer } from 'effect';
import { Util, type Json, type UtilApi } from '@/core/util.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import { isOurs, named, type Cloud } from './utils/cloud.ts';
import * as gateway from './utils/gateway.ts';
import { deniedNeeds } from './utils/denied.ts';
import { s } from './utils/json.ts';
import { PERMISSIONS } from './utils/permissions.ts';
import type { NetworkFailure } from './utils/types.ts';

export interface NetworkGateway {
  // make agentlab's Gateway rules match the wanted ones, ahead of every other rule
  readonly rules: (cloud: Cloud) => Effect.Effect<gateway.Seen, NetworkFailure>;
  // no client in front any more: agentlab's Gateway rules go; nobody else's are touched
  readonly dropRules: (cloud: Cloud) => Effect.Effect<void, NetworkFailure>;
}

export class NetworkGatewayService extends Context.Service<NetworkGatewayService, NetworkGateway>()(
  'agentlab/network/NetworkGatewayService',
) {
  static make(util: UtilApi, api: NetworkApi): NetworkGateway {
    const rules = (cloud: Cloud): Effect.Effect<gateway.Seen, NetworkFailure> =>
      Effect.gen(function* ruling() {
        const path = `/accounts/${cloud.account}/gateway/rules`;
        const all = yield* cloud.api
          .list('GET', path)
          .pipe(
            Effect.catchTag('ApiError', (error) =>
              deniedNeeds(error, `the token may not read Gateway rules: add "${PERMISSIONS.devices}"`),
            ),
          );
        const ours = new Map(all.filter((r) => isOurs(cloud, r)).map((r) => [s(r['name']), r]));
        const theirs = all.filter((r) => !ours.has(s(r['name'])));
        const specs = gateway.wanted(cloud.cfg);
        const [slots, moves] = gateway.places(theirs, specs.length);
        for (const [r, to] of moves) {
          const kept = Object.fromEntries(
            gateway.RULE_FIELDS.filter((k) => k in r && r[k] !== null).map((k) => [k, r[k]]),
          );
          yield* api.write(
            cloud,
            `move your network rule "${s(r['name'])}" from precedence ${s(r['precedence'])} to ${to}, so agentlab's ` +
              'rules can go first (its order among your rules and everything else about it stay the same)',
            'PUT',
            `${path}/${s(r['id'])}`,
            { ...kept, precedence: to },
          );
        }
        const keep = new Set<string>();
        const bodies: gateway.Rule[] = specs.map((w, n) => {
          const name = named(cloud, w.suffix);
          keep.add(name);
          const spec: gateway.RuleSpec = {
            filters: w.filters,
            action: w.action,
            traffic: w.traffic,
            identity: w.identity,
          };
          return {
            name,
            description: `made by agentlab (${gateway.stamp(spec)}); agentctl cloudflare setup keeps it in step`,
            enabled: true,
            precedence: slots[n] ?? 0,
            ...spec,
          };
        });
        const what = "agentlab's people reach agentlab, ahead of the account's own rules";
        const stale = [...ours.values()].filter((r) => !keep.has(s(r['name'])));
        // A precedence is held by one rule at a time: a rule that moves is removed first and added back in order; one
        // that only changes what it matches is updated in place, so it never lapses.
        const moved = bodies.filter((b) => ours.has(b.name) && ours.get(b.name)?.['precedence'] !== b.precedence);
        for (const r of [...stale, ...moved.map((b): Json => ours.get(b.name) ?? {})]) {
          yield* api.write(cloud, `remove the Gateway rule "${s(r['name'])}"`, 'DELETE', `${path}/${s(r['id'])}`);
        }
        for (const body of bodies) {
          const have = moved.includes(body) ? undefined : ours.get(body.name);
          const stamped = have !== undefined && s(have['description']).includes(gateway.stamp(gateway.specOf(body)));
          const change =
            have === undefined
              ? api.write(cloud, `add the Gateway rule "${body.name}": ${what}`, 'POST', path, body)
              : !stamped || !have['enabled']
                ? api.write(
                    cloud,
                    `update the Gateway rule "${body.name}": ${what}`,
                    'PUT',
                    `${path}/${s(have['id'])}`,
                    body,
                  )
                : Effect.void;
          yield* change.pipe(
            Effect.catch((error) =>
              util.warn(
                `Cloudflare refused the Gateway rule "${body.name}" (${error.message}); run setup again, or report it`,
              ),
            ),
          );
        }
        return { rules: theirs.length };
      });

    const dropRules = (cloud: Cloud): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* dropping() {
        const path = `/accounts/${cloud.account}/gateway/rules`;
        const all = yield* cloud.api.list('GET', path).pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (all === undefined) return;
        for (const r of all)
          if (isOurs(cloud, r))
            yield* api.write(cloud, `remove the Gateway rule "${s(r['name'])}"`, 'DELETE', `${path}/${s(r['id'])}`);
      });

    return { rules, dropRules };
  }

  static layer: Layer.Layer<NetworkGatewayService, never, Util | NetworkApiService> = Layer.effect(
    NetworkGatewayService,
    Effect.gen(function* made() {
      return NetworkGatewayService.of(NetworkGatewayService.make(yield* Util, yield* NetworkApiService));
    }),
  );
}
