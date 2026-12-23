// T3 Connect (T3's cloud relay, which skips the gate) is off in every agent unless [t3] connect allows it: the setting's
// parsing, the policy file and mount each agent gets, the firewall rule, and the agent image's own files.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { Effect } from 'effect';
import { render, type StacksRenderService } from '#agentctl/src/features/stacks/index.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { at, BASE, problems, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

const REPO = `${import.meta.dir}/../../../..`;
const image = (name: string): string => readFileSync(`${REPO}/image/${name}`, 'utf8');
const rendering: typeof StacksRenderService.Service = stacksOver(utilWith()).render;
const allowed = (): config.Cluster => resolve(BASE, { t3__connect: true });

describe('[t3] connect', () => {
  test('is off unless the cluster says true, and says so in cluster.json', () => {
    expect(resolve(BASE).t3.connect).toBe(false);
    expect(allowed().t3.connect).toBe(true);
    const json = JSON.parse(config.toJson(resolve(BASE))) as { t3: { connect: boolean } };
    expect(json.t3).toEqual({ connect: false });
  });

  test('takes true or false only, and no other key', () => {
    for (const bad of ['yes', 1, 'true']) expect(problems(BASE, { t3__connect: bad })).toContain('[t3] connect');
    expect(problems(BASE, { t3__relay: true })).toContain("unknown key 'relay'");
  });
});

describe('the policy T3 reads at its start', () => {
  test('turns T3 Connect off and manages nothing else', () => {
    expect(JSON.parse(render.t3Policy(resolve(BASE)))).toEqual({
      schemaVersion: 1,
      organization: 'agentlab',
      limits: { connect: false },
    });
  });

  test('manages nothing at all when the cluster allows T3 Connect', () => {
    expect(JSON.parse(render.t3Policy(allowed()))).toEqual({ schemaVersion: 1, organization: 'agentlab' });
  });

  test('is rendered for both settings, where every agent mounts it read-only over the image’s own', () => {
    for (const [cfg, text] of [
      [resolve(BASE), render.t3Policy(resolve(BASE))],
      [allowed(), render.t3Policy(allowed())],
    ] as const) {
      expect(Effect.runSync(rendering.allFiles(cfg)).get('t3/policy.json')).toBe(text);
      for (const a of cfg.agents) {
        const doc = Effect.runSync(rendering.agent(cfg, a));
        expect(at(doc, 'services', 'agent', 'volumes')).toContain(`${cfg.data}/rendered/t3:/etc/t3code:ro`);
      }
    }
  });

  test('reaches the container as a changed environment, so the next apply recreates it', () => {
    const env = (cfg: config.Cluster): unknown => {
      const a = cfg.agents[0] as config.AgentCfg;
      return at(Effect.runSync(rendering.agent(cfg, a)), 'services', 'agent', 'environment', 'AGENTLAB_T3_CONNECT');
    };
    expect(env(resolve(BASE))).toBe('');
    expect(env(allowed())).toBe('1');
  });
});

describe('the firewall', () => {
  const rule = 'th dport 7844 counter drop';

  test('stops agents reaching T3 Connect’s tunnel (Cloudflare’s port 7844, TCP and UDP) unless the cluster allows it', () => {
    const rules = render.firewall(resolve(BASE));
    const line = rules.split('\n').find((l) => l.includes(rule)) ?? '';
    expect(line).toContain('ip saddr @agents meta l4proto { tcp, udp }');
    // it sits in the forward chain, where an agent's traffic to the internet passes
    expect(rules.indexOf(line)).toBeGreaterThan(rules.indexOf('chain forward'));
    expect(render.firewall(allowed())).not.toContain('7844');
  });

  test('changes nothing else in the rules', () => {
    const lines = (cfg: config.Cluster) => render.firewall(cfg).split('\n');
    const closed = lines(resolve(BASE)).filter((l) => !l.includes(rule));
    expect(closed).toEqual(lines(allowed()));
  });
});

describe('the agent image', () => {
  test('ships T3’s policy, root-owned and read-only to the agent: T3 Connect off, nothing else', () => {
    expect(JSON.parse(image('t3-policy.json'))).toEqual(JSON.parse(render.t3Policy(resolve(BASE))));
    const dockerfile = image('Dockerfile');
    expect(dockerfile).toContain('COPY --chmod=644 image/t3-policy.json /etc/t3code/policy.json');
    expect(dockerfile).toMatch(/install -d -m 755 [^\n]*\/etc\/t3code /);
    // the COPY and the folder come before the image drops to the agent user, and nothing hands it the file
    const policy = dockerfile.indexOf('/etc/t3code/policy.json');
    expect(policy).toBeGreaterThan(0);
    expect(policy).toBeLessThan(dockerfile.indexOf('\nUSER agent'));
    expect(dockerfile).not.toMatch(/chown[^\n]*\/etc\/t3code/);
    expect(dockerfile).not.toMatch(/NOPASSWD:[^\n]*(t3|\/etc\/t3code)/);
  });

  test('runs the watch that revokes T3 Connect’s devices and reports to the hub', () => {
    expect(image('Dockerfile')).toContain('image/agent-t3-connect');
    expect(image('supervisord.conf')).toContain("[program:t3-connect]\ncommand=bash -lc 'exec agent-t3-connect'");
    expect(statSync(`${REPO}/image/agent-t3-connect`).mode & 0o111).not.toBe(0);
  });

  test('keeps the T3 server’s own start as it was', () => {
    expect(image('supervisord.conf')).toContain(
      "[program:t3]\ncommand=nice -n 10 bash -lc 'exec t3 serve --host 0.0.0.0 --port 3773'",
    );
  });
});
