// The doctor's host-agent checks: the unit, the pool, the paths a container can write, the tools, the sign-ins and T3's
// settings (its code index is checked with every other place a coding agent runs).
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Util, type Failed, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import type { Checks } from '@/features/stacks/index.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';
import { HostAgentStateService, type HostAgentState } from './state.service.ts';
import { mergeT3, POOL_SLICE, T3_SETTINGS, t3Defaults, UNIT } from './utils/hostagent.ts';

type Failure = Failed | TimeoutExpired;

export interface HostAgentChecks {
  readonly checks: (cfg: Cluster, c: Checks) => Effect.Effect<void, Failure>;
}

export class HostAgentChecksService extends Context.Service<HostAgentChecksService, HostAgentChecks>()(
  'agentlab/host-agent/HostAgentChecksService',
) {
  static make(util: UtilApi, probe: HostAgentProbe, state: HostAgentState): HostAgentChecks {
    const { host } = probe;
    const checks = (cfg: Cluster, c: Checks): Effect.Effect<void, Failure> =>
      Effect.gen(function* checking() {
        const ha = cfg.host_agent;
        const paths = yield* host.paths;
        if (!ha.enabled) {
          if (cfg.updates.git_auth === 'host-agent') {
            c.add(
              'host-agent-github',
              false,
              'host agent: off, so agentctl update (git_auth = "host-agent") cannot fetch the private origin',
              'set [host_agent] enabled = true, agentctl apply, then an admin signs it in to GitHub on the hub',
            );
          }
          if (yield* util.exists(paths.unit)) {
            c.add('host-agent', false, `${UNIT} is installed but [host_agent] is off`, 'agentctl apply', 'warning');
          }
          return;
        }
        const active = yield* host.active;
        c.add(
          'host-agent',
          active,
          active ? `host agent: running, T3 on ${ha.address}:${ha.port}` : `host agent: not running (${UNIT})`,
          `agentctl host-agent setup; then journalctl -u ${UNIT}`,
        );
        if (active) {
          const cgroup = yield* host.cgroup;
          const pooled = cgroup.startsWith(`/${POOL_SLICE}/`);
          c.add(
            'host-agent-pool',
            pooled,
            pooled
              ? `host agent: in the agents' memory pool (${POOL_SLICE})`
              : `host agent: outside ${POOL_SLICE} (${cgroup})`,
            'agentctl host-agent setup (it stops and starts the host agent)',
            'warning',
          );
        }
        if (ha.projects.length || ha.context) {
          const unsafe = yield* state.unsafePaths(cfg, yield* state.containerWritable(cfg));
          c.add(
            'host-agent-paths',
            !unsafe.length,
            unsafe.length
              ? `host agent: left out, a container can write ${unsafe.map(([p, m]) => `${p} (via ${m})`).join(', ')}`
              : 'host agent: no container can write its projects or context',
            'move them out of folders containers mount, or drop them from [host_agent]',
          );
        }
        if (!(yield* util.isRoot)) {
          c.sudo('host-agent-home', "the host agent's tools, sign-ins and T3 settings (its home is root's)");
          return;
        }
        const missing = yield* state.missingTools(ha.home);
        c.add(
          'host-agent-tools',
          !missing.length,
          missing.length ? `host agent: ${missing.join(', ')} not installed` : 'host agent: tools installed',
          `agentctl host-agent setup (installer logs in ${ha.home}/logs)`,
        );
        // its code index (host-agent-code-index) is codeindex.ts's, with every other place a coding agent runs
        const codexOff = yield* state.codexOff(ha.home);
        const signedIn = yield* state.signedIn(ha.home);
        const out = Object.entries(signedIn)
          .filter(([name, ok]) => !ok && !(name === 'codex' && codexOff))
          .map(([name]) => name);
        c.add(
          'host-agent-sign-ins',
          !out.length,
          out.length ? `host agent: not signed in to ${out.join(', ')}` : 'host agent: signed in',
          'an admin signs it in on the hub: Agents → host → Sign-ins',
          'warning',
        );
        if (cfg.updates.git_auth === 'host-agent') {
          c.add(
            'host-agent-github',
            signedIn['gh'] === true,
            signedIn['gh']
              ? 'host agent: signed in to GitHub, which agentctl update fetches the private origin with'
              : 'host agent: not signed in to GitHub, so agentctl update (git_auth = "host-agent") cannot fetch the private origin',
            'an admin signs it in to GitHub on the hub: Agents → host → Sign-ins',
          );
        }
        const settings = yield* util.loadObject(`${ha.home}/${T3_SETTINGS}`);
        c.add(
          'host-agent-bypass',
          settings['defaultRuntimeMode'] !== 'full-access',
          settings['defaultRuntimeMode'] === 'full-access'
            ? "host agent: T3's new chats run with full access, as root"
            : 'host agent: T3 never defaults to full access',
          'agentctl host-agent setup',
        );
        const applied = yield* state.readApplied(cfg);
        const due = mergeT3(settings, t3Defaults(cfg), applied.t3).set;
        const inT3 = yield* host.projects(cfg);
        const absent = ha.projects
          .filter((p) => !applied.projects.includes(p.path) && !inT3.some((l) => l.path === p.path && !l.deleted))
          .map((p) => p.name);
        c.add(
          'host-agent-setup',
          !due.length && !absent.length,
          due.length || absent.length
            ? `host agent: T3 lacks ${[...due, ...absent.map((n) => `project ${n}`)].join(', ')} from [host_agent]`
            : 'host agent: T3 matches [host_agent]',
          'agentctl host-agent setup --dry-run, then without it',
          'warning',
        );
        if (cfg.auth.mode === 'tailscale' || cfg.auth.mode === 'netbird') {
          const network = cfg.auth.mode === 'netbird' ? 'NetBird access' : 'tailnet';
          c.add(
            'host-agent-reach',
            true,
            `host agent: who reaches port ${ha.port} is the ${network} policy's call; T3 answers paired devices only`,
          );
        }
      });
    return { checks };
  }

  static layer: Layer.Layer<HostAgentChecksService, never, Util | HostAgentProbeService | HostAgentStateService> =
    Layer.effect(
      HostAgentChecksService,
      Effect.gen(function* made() {
        return HostAgentChecksService.of(
          HostAgentChecksService.make(yield* Util, yield* HostAgentProbeService, yield* HostAgentStateService),
        );
      }),
    );
}
