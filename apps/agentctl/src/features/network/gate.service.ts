// The gate's files (its OIDC client, session key and the https-live marker) and the HTTPS rollout they and the people's
// Access application make up: its state is read from what exists, and a write may only take a move HTTPS allows.
import { Context, Effect, Layer } from 'effect';
import { chmodSync, mkdirSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { Util, type Json, type UtilApi } from '@/core/util.ts';
import { moveTo } from '@/core/utils/machine.ts';
import { render } from '@/features/stacks/index.ts';
import { HTTPS, httpsState, type HttpsFacts } from './machine.ts';
import { named, type Cloud } from './utils/cloud.ts';
import { hasPort443 } from './utils/json.ts';
import { gateDir, GATE_FILES, LIVE } from './utils/names.ts';

export interface NetworkGate {
  // a gate secret's value ('' when it is not there)
  readonly secret: (cfg: Cluster, name: string) => Effect.Effect<string>;
  // write a gate secret readable only by the gate's uid; true when it changed
  readonly save: (cfg: Cluster, name: string, value: string) => Effect.Effect<boolean>;
  // whether the https-live marker exists
  readonly live: (cfg: Cluster) => Effect.Effect<boolean>;
  // the HTTPS rollout as `apps` (one read of the account's Access applications) and the marker show it
  readonly facts: (cloud: Cloud, apps: Json[]) => Effect.Effect<HttpsFacts>;
  // refuse a write that would take the rollout somewhere HTTPS doesn't allow (a dry run moves nothing)
  readonly move: (cloud: Cloud, before: HttpsFacts, after: HttpsFacts) => Effect.Effect<void>;
}

export class NetworkGateService extends Context.Service<NetworkGateService, NetworkGate>()(
  'agentlab/network/NetworkGateService',
) {
  static make(util: UtilApi): NetworkGate {
    const secret = (cfg: Cluster, name: string): Effect.Effect<string> =>
      Effect.map(util.readText(`${gateDir(cfg)}/${GATE_FILES[name] ?? name}`), (text) => (text ?? '').trim());

    const save = (cfg: Cluster, name: string, value: string): Effect.Effect<boolean> =>
      Effect.gen(function* saving() {
        const folder = gateDir(cfg);
        yield* Effect.sync(() => {
          mkdirSync(folder, { recursive: true, mode: 0o700 });
        });
        const path = `${folder}/${GATE_FILES[name] ?? name}`;
        const changed = yield* util.writeIfChanged(path, value, 0o400);
        if (yield* util.isRoot) {
          for (const [p, mode] of [
            [path, 0o400],
            [folder, 0o500],
          ] as const) {
            yield* util.chown(p, render.GATE_UID);
            yield* Effect.sync(() => {
              chmodSync(p, mode);
            });
          }
        }
        return changed;
      });

    const live = (cfg: Cluster): Effect.Effect<boolean> => util.exists(`${gateDir(cfg)}/${LIVE}`);

    const facts = (cloud: Cloud, apps: Json[]): Effect.Effect<HttpsFacts> =>
      Effect.map(live(cloud.cfg), (marker) => ({
        sign_in: apps.some((a) => a['name'] === named(cloud, 'sign-in')),
        port_443: hasPort443(apps.find((a) => a['name'] === cloud.name)),
        live: marker,
      }));

    const move = (cloud: Cloud, before: HttpsFacts, after: HttpsFacts): Effect.Effect<void> =>
      Effect.sync(() => {
        if (!cloud.plan.dry && httpsState(after) !== httpsState(before))
          moveTo(HTTPS, httpsState(before), httpsState(after));
      });

    return { secret, save, live, facts, move };
  }

  static layer: Layer.Layer<NetworkGateService, never, Util> = Layer.effect(
    NetworkGateService,
    Effect.gen(function* made() {
      return NetworkGateService.of(NetworkGateService.make(yield* Util));
    }),
  );
}
