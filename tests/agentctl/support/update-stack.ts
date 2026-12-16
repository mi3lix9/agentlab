// One agent stack deployed from `text`, with Docker and each agent's T3 faked: the stacks' real services answer from it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import * as config from '#tests/agentctl/support/config.ts';
import { Failed, type UtilApi } from '#agentctl/src/core/util.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import { deploy as stackFiles } from '#agentctl/src/features/stacks/index.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith, type UpdatesParts } from '#tests/agentctl/support/update-parts.ts';

export const CLUSTER = `
[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "{data}"
deploy = "compose"

[auth]
mode = "none"
admins = ["sara@example.com"]

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"
owner = "omar@example.com"
`;

export function cluster(data = '/srv/agentlab', extra = ''): config.Cluster {
  return config.resolve(Bun.TOML.parse(CLUSTER.replace('{data}', data) + extra) as Record<string, unknown>);
}

export function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof Failed || error instanceof IllegalStateError) return error.message;
    throw error;
  }
  throw new Error('it did not fail');
}

// the message of the Failed an Effect ends in
export async function failureOf(effect: Effect.Effect<unknown, unknown>): Promise<string> {
  try {
    await Effect.runPromise(effect);
  } catch (error) {
    if (error instanceof Failed) return error.message;
    throw error;
  }
  throw new Error('it did not fail');
}

const SETTLED = new Set(['completed', 'cancelled', 'failed', 'interrupted', 'rolled_back']);

export class Stack {
  readonly cfg: config.Cluster;
  readonly sara: config.AgentCfg;
  readonly omar: config.AgentCfg;
  readonly stack = 'agentlab-agent-sara';
  readonly text = 'services: {}\n';
  // the container runs sha256:running; the tag names this image now ('' when it cannot be read)
  imageNow = 'sha256:rebuilt';
  stopped = false; // docker ps lists no container
  t3: Record<string, [string, string, string][]> = {}; // agent id -> its T3 runs [run id, thread id, status]
  readonly util: UtilApi;
  readonly real: ReturnType<typeof stacksOver>;

  constructor(data: string, util: Partial<UtilApi> = {}) {
    this.cfg = cluster(data);
    this.sara = this.cfg.agents[0] as config.AgentCfg;
    this.omar = this.cfg.agents[1] as config.AgentCfg;
    this.util = utilWith({ run: fakeRun((cmd) => this.docker(cmd)), sleep: () => Effect.void, ...util });
    this.real = stacksOver(this.util);
    for (const stack of [this.stack, 'agentlab-agent-omar']) {
      mkdirSync(stackFiles.stackFolder(this.cfg, stack), { recursive: true });
      writeFileSync(stackFiles.composeFile(this.cfg, stack), this.text);
      Effect.runSync(this.real.deploy.markDeployed(this.cfg, stack, this.text));
    }
  }

  // the update over this host, the stacks' real services under it (what `parts` names replaces them)
  updates(parts: UpdatesParts = {}) {
    return updatesWith({
      ...parts,
      util: this.util,
      deploy: { ...this.real.deploy, ...parts.deploy },
      health: { ...this.real.health, ...parts.health },
      images: { ...this.real.images, ...parts.images },
      pins: { ...this.real.pins, ...parts.pins },
      layout: { ...this.real.layout, ...parts.layout },
      render: { ...this.real.render, ...parts.render },
    });
  }

  runs(agent: config.AgentCfg, rows: [string, string, string][]): void {
    this.t3[agent.id] = rows;
  }

  setStatus(agent: config.AgentCfg, status: string, where = 'running'): void {
    this.t3[agent.id] = (this.t3[agent.id] ?? []).map(([r, t, s]) => [r, t, s === where ? status : s]);
  }

  docker(cmd: string[]): Answer {
    if (cmd[0] === 'docker' && cmd[1] === 'ps') {
      if (this.stopped) return [0, ''];
      // the container of a stack: c-<its compose project>
      return [0, `c-${(cmd[cmd.indexOf('--filter') + 1] ?? '').split('=').at(-1) ?? ''}`];
    }
    if (cmd[0] === 'docker' && cmd[1] === 'exec' && cmd.includes('curl')) {
      const id = (cmd[5] ?? '').replace('c-agentlab-agent-', '');
      const unsettled = (this.t3[id] ?? []).filter(([, , s]) => !SETTLED.has(s)).map(([r, t]) => [r, t]);
      const body = cmd.at(-1)?.endsWith('/api/t3/busy') ? { busy: unsettled.length > 0 } : { runs: unsettled };
      return [0, `${JSON.stringify(body)}\n200`];
    }
    if (cmd[0] === 'docker' && cmd[1] === 'inspect') return [0, 'agentlab/agent:latest\tsha256:running'];
    if (cmd[0] === 'docker' && cmd[1] === 'image' && cmd[2] === 'inspect') {
      return this.imageNow ? [0, this.imageNow] : [1, 'Error response from daemon: No such image'];
    }
    return [0, ''];
  }

  why(text = this.text, force = false): [string, string] {
    const r = Effect.runSync(this.real.deploy.whyDeploy(this.cfg, this.stack, text, force));
    return [r.kind, r.detail];
  }
}
