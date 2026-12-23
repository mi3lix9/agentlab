// The host's read of the stacks and containers: the compose folders and `docker ps` (saved as containers.json each
// round), a stack's running container, and the network fixes a Compose or Coolify recreation made necessary.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Container, Containers } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { now } from '@/core/utils/clock.ts';
import type { Host } from '@/core/host-context.ts';
import { NetworkFixFailed } from './errors.ts';
import { capitalize } from '@agentlab/core/text-rules';
import { saveContainers } from './utils/containers.ts';
import { ALREADY_JOINED, ALREADY_LEFT, extraNetworks, tag, type NetworkFix, type Stack } from './utils/inventory.ts';

const docker = (host: Host, argv: readonly string[]) =>
  Effect.tryPromise({ try: () => host.run(argv), catch: failing('containers') });

interface Inventory {
  readonly stacks: (root: string) => Stack[];
  // The running agent container; under Coolify its project label is the service uuid.
  readonly agentContainer: (host: Host, agentId: string) => Effect.Effect<string | undefined, CheckFailed>;
  // containers.json, written each round.
  readonly snapshot: (host: Host) => Effect.Effect<Containers, CheckFailed>;
  // What is off: each running edge, gate and hub must be on every agent's network, each agent on its own only.
  readonly networkFixes: (host: Host, rows: readonly Container[]) => Effect.Effect<NetworkFix[], CheckFailed>;
  // The fix itself, each change an event on the hub's feed; a network already as the fix wants it is done, anything
  // else that failed fails the job, so it tries again.
  readonly applyFix: (host: Host, fix: NetworkFix) => Effect.Effect<void, CheckFailed | NetworkFixFailed>;
  // The round's snapshot, then a job for each network fix it shows is needed.
  readonly joinNetworks: (host: Host) => Effect.Effect<void, CheckFailed>;
}

export class StacksInventoryService extends Context.Service<StacksInventoryService, Inventory>()(
  'agentlab/stacks/StacksInventoryService',
) {
  static make(): Inventory {
    // The Coolify service uuid a stack was deployed under, else ''.
    const coolifyUuid = (root: string, name: string): string => {
      try {
        return readFileSync(join(root, name, '.coolify-service-uuid'), 'utf8').trim();
      } catch {
        return '';
      }
    };

    const stacks = (root: string): Stack[] => {
      if (!existsSync(root)) return [];
      const out: Stack[] = [];
      for (const name of readdirSync(root).sort()) {
        const file = join(root, name, 'docker-compose.yml');
        if (!existsSync(file)) continue;
        out.push({ id: name, uuid: coolifyUuid(root, name), file });
      }
      return out;
    };

    const joined = (host: Host, container: string) =>
      Effect.map(
        docker(host, ['docker', 'inspect', '-f', '{{json .NetworkSettings.Networks}}', container]),
        ({ out }) => {
          try {
            const parsed = JSON.parse(out || '{}') as unknown;
            return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
          } catch {
            return undefined;
          }
        },
      );

    const snapshot = (host: Host) =>
      Effect.gen(function* snapshotting() {
        const stackList = stacks(host.paths.compose);
        const { out } = yield* docker(host, ['docker', 'ps', '-a', '--format', '{{json .}}']);
        const rows = tag(out.split('\n'), stackList, host.cluster().hub.extra_stacks);
        const containers: Containers = {
          at: now(),
          items: rows,
          stacks: stackList.map((s) => ({ id: s.id, uuid: s.uuid })),
        };
        saveContainers(host.store, containers);
        return containers;
      });

    const networkFixes = (host: Host, rows: readonly Container[]) =>
      Effect.gen(function* fixing() {
        const nets = host.cluster().agents.map((a) => `agentlab-${a.id}`);
        const fixes: NetworkFix[] = [];
        for (const r of rows) {
          if (r.state !== 'running') continue;
          if (r.stack === 'agentlab-core' && ['edge', 'gate', 'hub'].includes(r.service)) {
            const on = yield* joined(host, r.name);
            if (!on) continue;
            const connect = nets.filter((n) => !(n in on));
            if (connect.length)
              fixes.push({ container: r.name, service: r.service, connect, disconnect: [], agent: '' });
          } else if (r.stack.startsWith('agentlab-agent-') && r.service === 'agent') {
            const on = yield* joined(host, r.name);
            if (!on) continue;
            const agent = r.stack.slice('agentlab-agent-'.length);
            const disconnect = extraNetworks(Object.keys(on), agent);
            if (disconnect.length)
              fixes.push({ container: r.name, service: r.service, connect: [], disconnect, agent });
          }
        }
        return fixes;
      });

    return {
      stacks,
      agentContainer: (host, agentId) =>
        Effect.gen(function* finding() {
          const stack = `agentlab-agent-${agentId}`;
          const project = coolifyUuid(host.paths.compose, stack) || stack;
          const { out } = yield* docker(host, [
            'docker',
            'ps',
            '-q',
            '--filter',
            `label=com.docker.compose.project=${project}`,
            '--filter',
            'label=com.docker.compose.service=agent',
          ]);
          return out.split(/\s+/).find(Boolean);
        }),
      snapshot,
      networkFixes,
      applyFix: (host, fix) =>
        Effect.gen(function* applying() {
          const failed: string[] = [];
          for (const net of fix.connect) {
            const alias = fix.service === 'hub' ? ['--alias', 'hub'] : []; // the gate stays unnamed there: see the deploy's connect
            const { code, out } = yield* docker(host, ['docker', 'network', 'connect', ...alias, net, fix.container]);
            if (code !== 0 && out.includes(ALREADY_JOINED)) continue;
            const agent = net.slice('agentlab-'.length);
            const service = capitalize(fix.service);
            host.events.record(
              'network',
              `${service} reconnected to the ${agent} agent`,
              code === 0
                ? 'Restarting it drops the link to each agent; without it the agent would be unreachable.'
                : `Could not reconnect: ${out.slice(-200)}`,
              code === 0,
            );
            if (code !== 0) failed.push(`${fix.container} -> ${net}: ${out.slice(-200)}`);
          }
          for (const net of fix.disconnect) {
            const { code, out } = yield* docker(host, ['docker', 'network', 'disconnect', net, fix.container]);
            if (code !== 0 && out.includes(ALREADY_LEFT)) continue;
            host.events.record(
              'network',
              `${fix.agent} agent isolated again after a deploy`,
              code === 0
                ? `Coolify adds every container it deploys to a network of its own (${net}); taken off it, so the agent ` +
                    'reaches only what its own network allows.'
                : `Could not take it off ${net}: ${out.slice(-200)}`,
              code === 0,
            );
            if (code !== 0) failed.push(`${fix.container} off ${net}: ${out.slice(-200)}`);
          }
          if (failed.length) return yield* Effect.fail(new NetworkFixFailed({ message: failed.join('; ') }));
        }),
      joinNetworks: (host) =>
        Effect.gen(function* joining() {
          const { items } = yield* snapshot(host);
          for (const fix of yield* networkFixes(host, items))
            yield* Effect.tryPromise({ try: () => host.enqueue.joinNetworks(fix), catch: failing('containers') });
        }),
    };
  }

  static readonly layer: Layer.Layer<StacksInventoryService> = Layer.sync(StacksInventoryService, () =>
    StacksInventoryService.of(StacksInventoryService.make()),
  );
}
