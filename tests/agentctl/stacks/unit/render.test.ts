// Ported from cli/tests/test_cli.py: Rendering, Yaml, TomlEdits, and Migration's rendering cases (bark, hub mounts).
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync } from 'node:fs';
import { companionList } from '#agentctl/src/features/apply/utils/applied.ts';
import { Effect } from 'effect';
import { privateHosts } from '#agentctl/src/features/network/utils/names.ts';
import * as config from '#tests/agentctl/support/config.ts';
import {
  channels,
  coolify,
  deploy,
  render,
  StacksPinsService,
  StacksRenderService,
} from '#agentctl/src/features/stacks/index.ts';
import * as tomledit from '#agentctl/src/core/utils/tomledit.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import * as yaml from '#agentctl/src/core/utils/yaml.ts';
import {
  at,
  BASE,
  EXAMPLE,
  HTTPS,
  NETBIRD,
  ONE,
  PUBLIC,
  problems,
  quiet,
  resolve,
  tempDir,
} from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

// the stacks' services over the real files, and what they answer about a cluster
const stacks = stacksOver(utilWith());
const pinned = Effect.runSync(stacks.pins.versions());
const rendering = stacks.render;
const coreOf = (cfg: config.Cluster) => Effect.runSync(rendering.core(cfg));
const edgeServiceOf = (cfg: config.Cluster) => Effect.runSync(rendering.edgeService(cfg));
const docketOf = (cfg: config.Cluster) => Effect.runSync(rendering.docket(cfg));
const barkOf = (cfg: config.Cluster) => Effect.runSync(rendering.bark(cfg));
const allFilesOf = (cfg: config.Cluster) => Effect.runSync(rendering.allFiles(cfg));

function agentDoc(cfg: config.Cluster, i: number): Rec {
  const a = cfg.agents[i];
  if (!a) throw new Error(`no agent ${i}`);
  return Effect.runSync(rendering.agent(cfg, a));
}

function companionDoc(cfg: config.Cluster, i: number): Rec {
  const c = cfg.companions[i];
  if (!c) throw new Error(`no companion ${i}`);
  return Effect.runSync(rendering.companion(cfg, c));
}

describe('Rendering', () => {
  const cfg = resolve(PUBLIC, {
    cluster__pair_domain: '{id}-t3.example.com',
    cluster__coolify_domain: 'agents-coolify.example.com',
  });
  const edge = render.edge(cfg);
  const routers = rec(at(edge, 'http', 'routers'));
  const middlewares = rec(at(edge, 'http', 'middlewares'));

  test('pass one strips, then checks, then hands to pass two', () => {
    const ingress = Object.entries(routers).filter(([, r]) => JSON.stringify(at(r, 'entryPoints')) !== '["routed"]');
    expect(ingress.length).toBeGreaterThan(0);
    for (const [name, r] of ingress) {
      const mws = strings(at(r, 'middlewares'));
      const first = rec(at(middlewares, mws[0] ?? '', 'headers', 'customRequestHeaders'));
      for (const header of render.CLIENT_HEADERS) if (header !== 'X-Agentlab-Site') expect(first[header]).toBe('');
      if (name.startsWith('pair-')) {
        expect(String(at(r, 'service')).endsWith('-t3')).toBe(true);
        expect(mws).toEqual([mws[0] ?? '', 'pair-https']);
        continue;
      }
      expect(at(r, 'service')).toBe('pass2');
      expect(mws.at(-1)).toBe('gate');
      expect(['agent', 'hub', 'coolify']).toContain(String(first['X-Agentlab-Site']));
    }
  });

  test('webhooks have no route until hooks_domain is set', () => {
    expect(Object.keys(routers).filter((name) => name.includes('hook'))).toEqual([]);
    expect(at(edgeServiceOf(cfg), 'networks')).not.toHaveProperty('agentlab-docket');
  });

  test('a webhook host is stamped hook, rate limited and named by the gate, then goes to Docket', () => {
    const on = resolve(PUBLIC, { cluster__hooks_domain: 'agents-hooks.example.com' });
    const dynamic = at(render.edge(on), 'http');
    const router = rec(at(dynamic, 'routers', 'in-hook'));
    expect(router['rule']).toBe('Host(`agents-hooks.example.com`)');
    expect(router['service']).toBe('pass2');
    expect(router['middlewares']).toEqual(['site-hook', 'hook-rate', 'gate-hook']);
    const stamped = rec(at(dynamic, 'middlewares', 'site-hook', 'headers', 'customRequestHeaders'));
    expect(stamped['X-Agentlab-Site']).toBe('hook');
    for (const header of render.CLIENT_HEADERS) if (header !== 'X-Agentlab-Site') expect(stamped[header]).toBe('');
    expect(at(dynamic, 'middlewares', 'gate-hook', 'forwardAuth', 'authResponseHeaders')).toEqual(render.HOOK_HEADERS);
    expect(at(dynamic, 'routers', 'hook', 'rule')).toBe(
      'Header(`X-Agentlab-Site`, `hook`) && Header(`X-Agentlab-Hook`, `github`)',
    );
    expect(at(dynamic, 'routers', 'hook-linear', 'service')).toBe('docket-hooks');
    expect(at(dynamic, 'services', 'docket-hooks', 'loadBalancer', 'servers')).toEqual([{ url: 'http://docket:8080' }]);
    expect(at(dynamic, 'middlewares', 'hooks-path', 'replacePathRegex', 'replacement')).toBe('/hooks/$1');
    expect(at(edgeServiceOf(on), 'networks')).toHaveProperty('agentlab-docket');
  });

  test('agentlab-local’s relay shares the webhook host and reaches only the hub’s /local paths', () => {
    const on = resolve(PUBLIC, { cluster__hooks_domain: 'agents-hooks.example.com' });
    const dynamic = at(render.edge(on), 'http');
    expect(at(dynamic, 'routers', 'hook-local', 'service')).toBe('hub');
    expect(at(dynamic, 'routers', 'hook-local', 'entryPoints')).toEqual(['routed']);
    const rule = String(at(dynamic, 'routers', 'hook-local', 'rule'));
    expect(rule).toBe(
      'Header(`X-Agentlab-Site`, `hook`) && Header(`X-Agentlab-Hook`, `local`) && PathRegexp(`^/local/(pair|[0-9a-f]{16}/(mcp|report|forget))$`)',
    );
    // the pattern is the one the hub's relay serves
    const path = new RegExp(/PathRegexp\(`([^`]+)`\)/.exec(rule)?.[1] ?? '$^');
    for (const ok of ['/local/pair', '/local/0123456789abcdef/mcp', '/local/0123456789abcdef/report']) {
      expect(path.test(ok)).toBe(true);
    }
    for (const no of [
      '/api/agents',
      '/local/pair/x',
      '/local/../api',
      '/local/0123456789abcdef',
      '/local/0123456789abcdef/mcp/x',
    ]) {
      expect(path.test(no)).toBe(false);
    }
    expect(routers).not.toHaveProperty('hook-local'); // off with the webhooks, until hooks_domain is set
  });

  test('the pair host tells T3 a request came over https, so the desktop app’s DPoP proof matches (#162)', () => {
    expect(at(middlewares, 'pair-https', 'headers', 'customRequestHeaders')).toEqual({ 'X-Forwarded-Proto': 'https' });
    const tls = rec(at(render.edge(resolve(HTTPS, { cluster__pair_domain: '{id}-t3.example.com' })), 'http'));
    expect(at(tls, 'routers', 'pair-sara', 'entryPoints')).toEqual(['websecure']);
    expect(at(tls, 'routers', 'pair-sara', 'middlewares')).toEqual(['strip', 'pair-https']);
  });

  test("the gate's answer is passed on", () => {
    expect(at(middlewares, 'gate', 'forwardAuth', 'authResponseHeaders')).toEqual(render.IDENTITY);
    expect(at(middlewares, 'gate', 'forwardAuth', 'address')).toBe('http://gate:8080/verify');
  });

  test('pass two is only reachable inside the edge', () => {
    expect(at(edgeServiceOf(cfg), 'command')).toContain('--entrypoints.routed.address=127.0.0.1:8089');
    for (const [name, r] of Object.entries(routers)) {
      if (at(r, 'service') !== 'pass2' && !name.startsWith('pair-')) expect(at(r, 'entryPoints')).toEqual(['routed']);
    }
    for (const r of Object.values(routers)) {
      if (JSON.stringify(at(r, 'entryPoints')) === '["routed"]') {
        expect(String(at(r, 'rule'))).toContain('Header(`X-Agentlab-Site`');
      }
    }
  });

  test('agent routes follow the gate', () => {
    expect(String(at(routers, 'sara-t3', 'rule'))).toContain('Header(`X-Agentlab-Agent`, `sara`)');
    expect(Number(at(routers, 'sara-accounts', 'priority'))).toBeGreaterThan(Number(at(routers, 'menu', 'priority')));
    expect(Number(at(routers, 'menu', 'priority'))).toBeGreaterThan(Number(at(routers, 'sara-t3', 'priority')));
    expect(at(routers, 'sara-accounts', 'middlewares')).toEqual(['strip-accounts']);
    expect(rec(routers['sara-terminal'])).not.toHaveProperty('middlewares');
  });

  test('the edge listens on loopback only', () => {
    expect(at(edgeServiceOf(cfg), 'ports')).toEqual(['127.0.0.1:8088:8088']);
  });

  test("the edge's health check pings it on loopback with the flags it runs with", () => {
    const edge = edgeServiceOf(cfg);
    const check = strings(at(edge, 'healthcheck', 'test'));
    expect(check.slice(0, 3)).toEqual(['CMD', 'traefik', 'healthcheck']);
    expect(check).toContain('--entrypoints.ping.address=127.0.0.1:8082');
    for (const flag of check.slice(3)) expect(at(edge, 'command')).toContain(flag);
    expect(rec(coreOf(cfg).services['edge'])).toHaveProperty('healthcheck');
  });

  test('an agent container carries the cluster’s process cap, and none when it is 0', () => {
    expect(rec(at(agentDoc(cfg, 0), 'services', 'agent'))['pids_limit']).toBe(16384);
    const small = resolve(PUBLIC, { limits__agent_pids: 4096 });
    expect(rec(at(agentDoc(small, 0), 'services', 'agent'))['pids_limit']).toBe(4096);
    const off = resolve(PUBLIC, { limits__agent_pids: 0 });
    expect(rec(at(agentDoc(off, 0), 'services', 'agent'))).not.toHaveProperty('pids_limit');
  });

  test('the edge keeps no access log unless the cluster says, and then one without headers or paths', () => {
    expect(strings(at(edgeServiceOf(cfg), 'command')).filter((f) => f.startsWith('--accesslog'))).toEqual([]);
    expect(strings(at(edgeServiceOf(cfg), 'volumes')).some((v) => v.includes('/var/log/traefik'))).toBe(false);
    const on = resolve(PUBLIC, { cluster__access_log: true });
    const edge = edgeServiceOf(on);
    const command = strings(at(edge, 'command'));
    expect(command).toContain('--accesslog=true');
    expect(command).toContain('--accesslog.filepath=/var/log/traefik/access.log');
    expect(command).toContain('--accesslog.format=json');
    // no header is kept (so no Cookie or Authorization), and the path (it holds the query string) is dropped
    expect(command).toContain('--accesslog.fields.headers.defaultmode=drop');
    expect(command.filter((f) => /accesslog\.fields\.headers\.names/i.test(f))).toEqual([]);
    expect(command).toContain('--accesslog.fields.names.RequestPath=drop');
    expect(strings(at(edge, 'volumes'))).toContain('/srv/agentlab/logs/edge:/var/log/traefik');
    // the health check still runs with flags the edge has
    for (const flag of strings(at(edge, 'healthcheck', 'test')).slice(3)) expect(command).toContain(flag);
  });

  test('the gate and the hub write the admin audit log in a folder of their own', () => {
    const { gate, hub } = coreOf(cfg).services;
    expect(strings(at(gate, 'volumes'))).toContain('/srv/agentlab/audit/gate:/audit');
    expect(strings(at(hub, 'volumes'))).toContain('/srv/agentlab/audit/hub:/audit');
    expect(at(gate, 'environment', 'GATE_AUDIT')).toBe('/audit/admin-access.jsonl');
    expect(at(hub, 'environment', 'HUB_AUDIT')).toBe('/audit/admin-access.jsonl');
  });

  test('agents publish nothing and have a fixed address', () => {
    const body = agentDoc(cfg, 0);
    const svc = rec(at(body, 'services', 'agent'));
    expect(svc).not.toHaveProperty('ports');
    expect(at(svc, 'networks', 'agentlab-sara', 'ipv4_address')).toBe('10.207.1.2');
    expect(at(svc, 'networks', 'agentlab-sara', 'interface_name')).toBe('veth-agentlab'); // not advertised by T3
    expect(svc['runtime']).toBe('sysbox-runc');
    expect(svc).not.toHaveProperty('security_opt');
    expect(svc).not.toHaveProperty('user');
    expect(at(svc, 'environment', 'AGENTLAB_ISOLATION')).toBe('sysbox');
    expect(strings(svc['devices'])).toContain('/dev/net/tun');
    expect(body['networks']).toEqual({ 'agentlab-sara': { external: true, name: 'agentlab-sara' } });
    for (const key of [
      'AGENT_ID',
      'AGENT_OWNER',
      'AGENTLAB_DOMAIN',
      'AGENTLAB_HUB_URL',
      'AGENTLAB_PAIR_HOST',
      'AGENTLAB_AUTH_MODE',
      'ANDROID_ENABLED',
      'ANDROID_SYSTEM_IMAGE',
    ]) {
      expect(rec(svc['environment'])).toHaveProperty(key);
    }
  });

  test('the file manager sidecar', () => {
    const files = rec(at(agentDoc(cfg, 0), 'services', 'files'));
    expect(files['image']).toBe(pinned.images.filebrowser);
    expect(files['user']).toBe('1000:1000');
    expect(Object.keys(rec(files['networks']))).toEqual(['agentlab-sara']);
    // a fixed address beside the agent's, below the network's dynamic range (.128/25), so the firewall can name it
    expect(at(files, 'networks', 'agentlab-sara', 'ipv4_address')).toBe('10.207.1.3');
    expect(at(files, 'networks', 'agentlab-sara', 'aliases')).toEqual(['files-sara']);
    expect(strings(files['volumes'])).toContain('/srv/agentlab/agents/sara/home:/home-agent:ro');
    expect(strings(files['volumes'])).toContain('/srv/agentlab/agents/sara/workspace:/workspace');
    expect(files).not.toHaveProperty('ports');
    expect(String(at(routers, 'sara-files', 'rule'))).toContain('PathPrefix(`/_agentlab/files`)');
    expect(rec(routers['sara-files'])).not.toHaveProperty('middlewares');
    expect(at(edge, 'http', 'services', 'sara-files', 'loadBalancer', 'servers')).toEqual([
      { url: 'http://files-sara:80' },
    ]);
    const conf = render.filesConfig();
    for (const line of ['baseURL: /_agentlab/files', 'noauth: true', 'showHidden: true', 'folderName: node_modules']) {
      expect(conf).toContain(line);
    }
    // the home is browsable but not indexed; the workspace still is
    const [workspace, home] = conf.split('name: home');
    expect(home).toContain('- folderPath: /\n            viewable: true');
    expect(workspace).not.toContain('folderPath');
    // no storage bars: File Browser can't show what the agent has stored on disk, only indexed or pool-wide sizes
    expect(conf).toContain('frontend:\n  disableUsedPercentage: true');
  });

  test("the file manager's config hash redeploys it only when the config changes", () => {
    const hash = render.filesConfigHash(render.filesConfig());
    const env = rec(at(agentDoc(cfg, 0), 'services', 'files', 'environment'));
    expect(env['AGENTLAB_CONFIG_HASH']).toBe(hash);
    expect(render.filesConfigHash(`${render.filesConfig()}# changed\n`)).not.toBe(hash);

    const [d, done] = tempDir();
    try {
      const c = resolve(BASE, { cluster__data: d });
      const stack = 'agentlab-agent-sara';
      const text = allFilesOf(c).get(`compose/${stack}/docker-compose.yml`) ?? '';
      expect(text).toContain(`AGENTLAB_CONFIG_HASH: "${hash}"`);
      mkdirSync(deploy.stackFolder(c, stack), { recursive: true });
      // deployed with an older config: the new hash changes the stack
      const deploying = stacks.deploy;
      Effect.runSync(deploying.markDeployed(c, stack, text.replace(hash, render.filesConfigHash('old config'))));
      expect(Effect.runSync(deploying.changedSinceDeploy(c, stack, text))).toBe(true);
      // deployed with this config: rendering again leaves it alone
      Effect.runSync(deploying.markDeployed(c, stack, text));
      expect(allFilesOf(c).get(`compose/${stack}/docker-compose.yml`)).toBe(text);
      expect(Effect.runSync(deploying.changedSinceDeploy(c, stack, text))).toBe(false);
    } finally {
      done();
    }
  });

  test('unconfined and android', () => {
    const c = resolve(BASE, { cluster__isolation: 'unconfined', android__enabled: true });
    const live = utilWith();
    const withKvm = utilWith({
      readText: (path) => (path === '/etc/group' ? Effect.succeed('kvm:x:993:\n') : live.readText(path)),
    });
    const rendering = StacksRenderService.make(withKvm, StacksPinsService.make(withKvm));
    const first = c.agents[0];
    if (!first) throw new Error('no agent');
    const svc = rec(at(Effect.runSync(rendering.agent(c, first)), 'services', 'agent'));
    expect(svc).not.toHaveProperty('runtime');
    expect(strings(svc['security_opt'])).toContain('seccomp=unconfined');
    expect(at(svc, 'environment', 'AGENTLAB_ISOLATION')).toBe('unconfined');
    expect(strings(svc['devices'])).toContain('/dev/kvm');
    expect(svc['group_add']).toEqual(['993']);
    expect(strings(svc['volumes']).some((v) => v.endsWith(':/opt/android-sdk:ro'))).toBe(true);
  });

  test('gpu = true gives that agent the NVIDIA driver, the others nothing', () => {
    const c = resolve(BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\ngpu = true'));
    const host = new Set(['/dev/nvidia0', '/dev/nvidiactl', '/dev/nvidia-uvm', '/usr/bin/nvidia-smi']);
    for (const [name] of render.NVIDIA_LIBS) host.add(`/usr/lib/x86_64-linux-gnu/lib${name}.so.610.57.04`);
    const live = utilWith();
    const withGpu = utilWith({
      readText: (path) =>
        path === '/proc/driver/nvidia/version'
          ? Effect.succeed('NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  610.57.04  Release Build\n')
          : live.readText(path),
      exists: (path) => Effect.succeed(host.has(path)),
    });
    const rendering = StacksRenderService.make(withGpu, StacksPinsService.make(withGpu));
    const [sara, omar] = c.agents;
    if (!sara || !omar) throw new Error('no agents');
    const svc = rec(at(Effect.runSync(rendering.agent(c, sara)), 'services', 'agent'));
    const devices = strings(svc['devices']);
    for (const d of ['/dev/nvidia0', '/dev/nvidiactl', '/dev/nvidia-uvm']) expect(devices).toContain(d);
    expect(devices).not.toContain('/dev/nvidia1'); // only the nodes the host has
    const volumes = strings(svc['volumes']);
    expect(volumes).toContain('/usr/lib/x86_64-linux-gnu/libcuda.so.610.57.04:/usr/local/nvidia/lib/libcuda.so.1:ro');
    expect(volumes).toContain(
      '/usr/lib/x86_64-linux-gnu/libnvidia-nvvm.so.610.57.04:/usr/local/nvidia/lib/libnvidia-nvvm.so.4:ro',
    );
    expect(volumes).toContain('/usr/bin/nvidia-smi:/usr/local/bin/nvidia-smi:ro');
    expect(volumes.filter((v) => v.includes('nvidia')).every((v) => v.endsWith(':ro'))).toBe(true);
    expect(at(svc, 'environment', 'LD_LIBRARY_PATH')).toBe('/usr/local/nvidia/lib');
    expect(at(svc, 'environment', 'AGENTLAB_GPU')).toBe('610.57.04');
    const other = rec(at(Effect.runSync(rendering.agent(c, omar)), 'services', 'agent'));
    expect(strings(other['devices']).some((d) => d.includes('nvidia'))).toBe(false);
    expect(strings(other['volumes']).some((v) => v.includes('nvidia'))).toBe(false);
    expect(at(other, 'environment', 'LD_LIBRARY_PATH')).toBeUndefined();
  });

  test('gpu = true on a host without an NVIDIA driver renders no GPU', () => {
    const c = resolve(BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\ngpu = true'));
    const live = utilWith();
    const none = utilWith({
      readText: (path) => (path === '/proc/driver/nvidia/version' ? Effect.succeed(undefined) : live.readText(path)),
      exists: (path) => (path === '/dev/dxg' ? Effect.succeed(false) : live.exists(path)),
    });
    const rendering = StacksRenderService.make(none, StacksPinsService.make(none));
    const sara = c.agents[0];
    if (!sara) throw new Error('no agent');
    const svc = rec(at(Effect.runSync(rendering.agent(c, sara)), 'services', 'agent'));
    expect(strings(svc['devices']).some((d) => d.includes('nvidia'))).toBe(false);
    expect(at(svc, 'environment', 'AGENTLAB_GPU')).toBeUndefined();
  });

  test('gpu must be a boolean', () => {
    const text = BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\ngpu = "yes"');
    expect(problems(text)).toContain('gpu must be true or false');
    expect(render.nvidiaVersionOf(undefined)).toBeNull();
    expect(render.nvidiaVersionOf('NVRM version: NVIDIA UNIX x86_64 Kernel Module  550.54.14  Thu Feb 22\n')).toBe(
      '550.54.14',
    );
  });

  test("on WSL gpu = true gives that agent Windows' driver, once, even when Chrome has the card already", () => {
    const live = utilWith();
    const wsl = utilWith({
      exists: (path) =>
        ['/dev/dxg', '/usr/lib/wsl/lib/nvidia-smi'].includes(path) ? Effect.succeed(true) : live.exists(path),
    });
    const rendering = StacksRenderService.make(wsl, StacksPinsService.make(wsl));
    for (const chrome of [true, false]) {
      const c = resolve(BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\ngpu = true'), {
        gpu__enabled: chrome,
      });
      const [sara, omar] = c.agents.map((a) => rec(at(Effect.runSync(rendering.agent(c, a)), 'services', 'agent')));
      expect(strings(sara?.['devices']).filter((d) => d === '/dev/dxg')).toHaveLength(1);
      expect(strings(sara?.['volumes']).filter((v) => v.includes('wsl'))).toEqual([
        '/usr/lib/wsl:/usr/lib/wsl:ro',
        '/usr/lib/wsl/lib/nvidia-smi:/usr/local/bin/nvidia-smi:ro',
      ]);
      expect(at(sara, 'environment')).toMatchObject({
        LD_LIBRARY_PATH: '/usr/lib/wsl/lib',
        AGENTLAB_GPU: 'wsl',
        UV_TORCH_BACKEND: 'auto',
        PIP_EXTRA_INDEX_URL: '',
      });
      expect(at(omar, 'environment', 'AGENTLAB_GPU')).toBeUndefined();
    }
  });

  test('the graphics card reaches the agents only when it is allowed and there', () => {
    const agentOn = (card: boolean, enabled: boolean) => {
      const live = utilWith();
      const util = utilWith({ exists: (path) => (path === '/dev/dxg' ? Effect.succeed(card) : live.exists(path)) });
      const c = resolve(BASE, { gpu__enabled: enabled });
      const first = c.agents[0];
      if (!first) throw new Error('no agent');
      const rendering = StacksRenderService.make(util, StacksPinsService.make(util));
      const svc = rec(at(Effect.runSync(rendering.agent(c, first)), 'services', 'agent'));
      return [...strings(svc['devices']), ...strings(svc['volumes'])];
    };
    const card = (mounts: string[]) => mounts.filter((m) => /dxg|wsl/.test(m));
    expect(card(agentOn(true, true))).toEqual(['/dev/dxg', '/usr/lib/wsl:/usr/lib/wsl:ro']);
    expect(card(agentOn(true, false))).toEqual([]);
    expect(card(agentOn(false, true))).toEqual([]);
    expect(problems(BASE, { gpu__enabled: 'yes' })).toContain('[gpu] enabled');
  });

  describe('the iOS simulator', () => {
    const on = resolve(BASE, { ios__enabled: true });
    const none: render.Reads['iosGpu'] = { render: [], udmabuf: false, nvidiaDevices: [], nvidiaFiles: [] };
    const svcOf = (cfg: config.Cluster, gpu: render.Reads['iosGpu'], ios = true) => {
      const first = cfg.agents[0];
      if (!first) throw new Error('no agent');
      return rec(
        at(
          render.agent(cfg, { images: pinned.images, kvm: null, gpu: false, nvidia: null, iosGpu: gpu, ios }, first),
          'services',
          'agent',
        ),
      );
    };
    const ASSETS = [
      '/srv/agentlab/shared/ios/x86sim.AppImage:/opt/ios/x86sim.AppImage:ro',
      '/srv/agentlab/shared/ios/applesim:/home/agent/.local/share/x86sim/applesim:ro',
      '/srv/agentlab/shared/ios/devicemodels:/home/agent/.local/share/x86sim/devicemodels:ro',
      '/srv/agentlab/agents/sara/ios-runtime/ios-27.2-24B8117-arm64:/home/agent/.local/share/x86sim/runtimes/ios-27.2-24B8117-arm64',
    ];
    const iosDevices = (svc: Rec) => strings(svc['devices']).filter((d) => d !== '/dev/fuse' && d !== '/dev/net/tun');

    test('NVIDIA: its devices, its libraries read-only, and the render node', () => {
      const svc = svcOf(on, {
        render: ['/dev/dri/renderD128'],
        udmabuf: false,
        nvidiaDevices: ['/dev/nvidia0', '/dev/nvidiactl'],
        nvidiaFiles: ['/usr/lib/x86_64-linux-gnu/libcuda.so.550.54', '/usr/lib/x86_64-linux-gnu/libnvidia-ml.so'],
      });
      expect(iosDevices(svc)).toEqual(['/dev/dri/renderD128', '/dev/nvidia0', '/dev/nvidiactl']);
      const mounts = [
        ...ASSETS,
        '/usr/lib/x86_64-linux-gnu/libcuda.so.550.54:/opt/ios/nvidia/libcuda.so.550.54:ro',
        '/usr/lib/x86_64-linux-gnu/libnvidia-ml.so:/opt/ios/nvidia/libnvidia-ml.so:ro',
      ];
      for (const m of mounts) expect(strings(svc['volumes'])).toContain(m);
      expect(svc['tmpfs']).toEqual(['/run/user/1000:uid=1000,gid=1000,mode=700']);
      expect(svc['shm_size']).toBe('2gb');
      expect(at(svc, 'environment', 'IOS_ENABLED')).toBe('1');
      expect(at(svc, 'environment', 'IOS_RUNTIME')).toBe('ios-27.2-24B8117-arm64');
    });

    test('Intel or AMD: the render node and udmabuf', () => {
      const svc = svcOf(on, { ...none, render: ['/dev/dri/renderD128', '/dev/dri/renderD129'], udmabuf: true });
      expect(iosDevices(svc)).toEqual(['/dev/dri/renderD128', '/dev/dri/renderD129', '/dev/udmabuf']);
      expect(strings(svc['volumes']).filter((v) => v.includes('/opt/ios/nvidia'))).toEqual([]);
      for (const m of ASSETS) expect(strings(svc['volumes'])).toContain(m);
    });

    test('no GPU: no GPU devices, still the assets, tmpfs and env', () => {
      const svc = svcOf(on, none);
      expect(iosDevices(svc)).toEqual([]);
      for (const m of ASSETS) expect(strings(svc['volumes'])).toContain(m);
      expect(svc['tmpfs']).toEqual(['/run/user/1000:uid=1000,gid=1000,mode=700']);
      expect(svc['shm_size']).toBe('2gb');
      expect(rec(svc['environment'])).toMatchObject({ IOS_ENABLED: '1', IOS_RUNTIME: 'ios-27.2-24B8117-arm64' });
    });

    test('on but not installed yet: no mounts or devices (Docker would create them as root folders), still the env', () => {
      const svc = svcOf(on, { ...none, render: ['/dev/dri/renderD128'] }, false);
      expect(JSON.stringify(svc['volumes'])).not.toMatch(/ios|x86sim/);
      expect(iosDevices(svc)).toEqual([]);
      expect(rec(svc['environment'])).toMatchObject({ IOS_ENABLED: '1' });
    });

    test('off: nothing of it, even with a GPU', () => {
      const svc = svcOf(resolve(), { ...none, render: ['/dev/dri/renderD128'], udmabuf: true });
      expect(JSON.stringify(svc)).not.toMatch(/ios|x86sim|udmabuf|renderD|run\/user/i);
      expect(svc['shm_size']).toBe('1gb');
      expect(svc).not.toHaveProperty('tmpfs');
    });

    test('the render service reads the GPU only when iOS is on', () => {
      const live = utilWith();
      const util = utilWith({
        list: (dir) => Effect.succeed(dir === '/dev/dri' ? ['card0', 'renderD128', 'renderD129'] : []),
        exists: (p) => Effect.succeed(['/dev/udmabuf', '/dev/nvidia0', '/dev/nvidiactl'].includes(p)),
        readText: (p) =>
          p === '/etc/cdi/nvidia.yaml'
            ? Effect.succeed('  - hostPath: /usr/lib/libcuda.so.1\n  - hostPath: /dev/nvidia0\n')
            : live.readText(p),
      });
      const rendering = StacksRenderService.make(util, StacksPinsService.make(util));
      expect(Effect.runSync(rendering.reads(on)).iosGpu).toEqual({
        render: ['/dev/dri/renderD128', '/dev/dri/renderD129'],
        udmabuf: true,
        nvidiaDevices: ['/dev/nvidia0', '/dev/nvidiactl'],
        nvidiaFiles: ['/usr/lib/libcuda.so.1'],
      });
      expect(Effect.runSync(rendering.reads(resolve())).iosGpu).toEqual(none);
      expect(Effect.runSync(rendering.reads(on)).ios).toBe(false); // nothing installed under /srv/agentlab/shared/ios
    });

    test('the CDI spec yields the libraries to mount, not devices or other files', () => {
      const spec = [
        'containerEdits:',
        '  mounts:',
        '  - hostPath: /usr/lib/x86_64-linux-gnu/libcuda.so.550.54.14',
        '    containerPath: /usr/lib/x86_64-linux-gnu/libcuda.so.550.54.14',
        '  - hostPath: "/usr/lib/x86_64-linux-gnu/libnvidia-ml.so"',
        "  - hostPath: '/usr/lib/libEGL_nvidia.so.0'",
        '  - hostPath: /usr/bin/nvidia-smi',
        '  - hostPath: /lib/firmware/nvidia/550.54.14/gsp_ga10x.bin',
        '  - hostPath: /usr/lib/libsomething.sock',
        '  deviceNodes:',
        '  - hostPath: /dev/nvidia0',
        '    path: /dev/nvidia0',
      ].join('\n');
      expect(render.nvidiaFilesOf(spec)).toEqual([
        '/usr/lib/x86_64-linux-gnu/libcuda.so.550.54.14',
        '/usr/lib/x86_64-linux-gnu/libnvidia-ml.so',
        '/usr/lib/libEGL_nvidia.so.0',
      ]);
      expect(render.nvidiaFilesOf(undefined)).toEqual([]);
    });
  });

  test('tinyauth runs before the gate', () => {
    const c = resolve(
      `${BASE.replace('mode = "cloudflare-access"', 'mode = "tinyauth"')}
[auth.tinyauth]
domain = "login.example.com"
google_client_id_file = "/s/id"
google_client_secret_file = "/s/secret"
`,
    );
    const e = render.edge(c);
    expect(at(e, 'http', 'routers', 'in-agent', 'middlewares')).toEqual(['site-agent', 'tinyauth', 'gate']);
    expect(rec(at(e, 'http', 'middlewares', 'site-agent', 'headers', 'customRequestHeaders'))).toHaveProperty(
      'Remote-Email',
    );
    expect(at(e, 'http', 'routers', 'in-agent', 'tls')).toEqual({ certResolver: 'le' });
    const core = coreOf(c).services;
    expect(String(at(core, 'tinyauth', 'image'))).toBe(pinned.images.tinyauth);
    expect(String(at(core, 'tinyauth', 'environment', 'OAUTH_WHITELIST'))).toContain('boss@example.com');
    expect(strings(at(core, 'edge', 'ports'))).toContain('80:80');
    c.auth.allow_domains = ['example.com'];
    const whitelist = String(at(coreOf(c).services, 'tinyauth', 'environment', 'OAUTH_WHITELIST')).split(',');
    expect(whitelist).toContain('boss@example.com');
    expect(whitelist).toContain('/^[^@]+@example\\.com$/');
  });

  test('tailscale uses entrypoints, not hosts', () => {
    const c = resolve(
      BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"').replace(
        'hub_domain = "agents-hub.example.com"\n',
        '',
      ),
    );
    expect(c.hub_domain).toBe(c.domain);
    const r = rec(at(render.edge(c), 'http', 'routers'));
    expect(at(r, 'in-hub', 'entryPoints')).toEqual(['hubingress']);
    expect(at(r, 'in-agent', 'entryPoints')).toEqual(['ingress']);
    expect(strings(at(edgeServiceOf(c), 'ports'))).toContain('127.0.0.1:8090:8090');
  });

  test('published ports render', () => {
    const text = `${BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(
      'mode = "cloudflare-access"',
      'mode = "none"',
    )}\n[agents.publish]\nt3 = 7101\nterminal = 7104\nfiles = 7105\n`;
    const c = resolve(text, { cluster__publish_address: '0.0.0.0', hub__publish: 7190 });
    const services = at(agentDoc(c, 1), 'services');
    expect(at(services, 'agent', 'ports')).toEqual(['0.0.0.0:7101:3773', '0.0.0.0:7104:7681']);
    expect(at(services, 'files', 'ports')).toEqual(['0.0.0.0:7105:80']);
    expect(at(coreOf(c).services, 'hub', 'ports')).toEqual(['0.0.0.0:7190:8082']); // its published listener
  });

  test('the firewall names every agent and its file manager sidecar', () => {
    const rules = render.firewall(cfg);
    expect(rules).toContain('elements = { 10.207.1.2, 10.207.1.3, 10.207.2.2, 10.207.2.3 }');
    expect(rules).toContain('ip daddr 10.207.0.0/16 ct state new counter drop');
    expect(rules).toContain('ip saddr @agents ct state established,related accept');
    expect(rules.indexOf('delete table inet agentlab')).toBeLessThan(rules.indexOf('table inet agentlab {'));
  });

  // the edge dials the sidecar (a new connection into it, saddr the edge's): only a rule on its own new connections
  // out may name the set, never one on traffic to it
  test('the firewall stops a sidecar opening connections but never the edge dialling it', () => {
    const rules = render.firewall(cfg);
    const sidecars = ['10.207.1.3', '10.207.2.3'];
    const dropsAndAccepts = rules.split('\n').filter((l) => /ip (saddr|daddr)/.test(l));
    expect(dropsAndAccepts).toEqual([
      '        ip saddr @agents ct state established,related accept',
      '        ip saddr @agents counter drop comment "agent to host"',
      '        ip saddr @agents ip daddr 10.207.0.0/16 ct state new counter drop comment "agent to cluster"',
      // T3 Connect's tunnel port (tests/agentctl/stacks/unit/t3-connect.test.ts)
      '        ip saddr @agents meta l4proto { tcp, udp } th dport 7844 counter drop comment "T3 Connect: its tunnel is off unless [t3] connect = true"',
    ]);
    // no rule reads the destination as an agent or sidecar address, so edge -> files-<id> is untouched
    expect(rules).not.toContain('daddr @agents');
    for (const ip of sidecars) expect(rules.replace(/elements = \{[^}]*\}/, '')).not.toContain(ip);
  });

  // a clean stop (Docker or WSL restarting) must not leave a service down, nor a chatty one fill the disk
  test('every service of every stack comes back after Docker restarts, its log rotated', () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "both"\nagent = "sara"\n`);
    const docs: [string, Rec][] = [
      ['core', coreOf(c)],
      ['docket', docketOf(c)],
      ['bark', barkOf(c)],
      ...c.agents.map((a, i): [string, Rec] => [`agent ${a.id}`, agentDoc(c, i)]),
      ['companion', companionDoc(c, 0)],
    ];
    const policies = docs.flatMap(([stack, doc]) =>
      Object.entries(rec(doc['services'])).map(([name, svc]) => [`${stack}/${name}`, rec(svc)['restart']]),
    );
    expect(policies.map(([name]) => name)).toContain('companion/queue');
    expect(policies.filter(([, restart]) => restart !== 'unless-stopped')).toEqual([]);
    // and keeps at most 30 MB of log, in every compose file written
    const composed = [...allFilesOf(c)].filter(([rel]) => rel.endsWith('docker-compose.yml'));
    const logging = composed.flatMap(([rel, text]) =>
      Object.entries(rec(rec(Bun.YAML.parse(text))['services'])).map(([name, svc]) => [
        `${rel}/${name}`,
        rec(svc)['logging'],
      ]),
    );
    expect(logging.map(([name]) => name)).toContain('compose/agentlab-core/docker-compose.yml/hub');
    expect(logging.length).toBeGreaterThanOrEqual(policies.length);
    expect(logging.filter(([, l]) => JSON.stringify(l) !== JSON.stringify(render.LOGGING))).toEqual([]);
  });

  test('every service has [limits] service_memory as its ceiling: tiny fixed caps killed the companion, and only an agent has its own', () => {
    const base = `${BASE}\n[[companions]]\nname = "both"\nagent = "sara"\n`;
    const ceilings = (c: config.Cluster): { name: string; limit: unknown }[] => {
      const stacks: { stack: string; doc: Rec }[] = [
        { stack: 'core', doc: coreOf(c) },
        { stack: 'docket', doc: docketOf(c) },
        { stack: 'bark', doc: barkOf(c) },
        ...c.agents.map((a, i) => ({ stack: `agent ${a.id}`, doc: agentDoc(c, i) })),
        { stack: 'companion', doc: companionDoc(c, 0) },
      ];
      return stacks.flatMap(({ stack, doc }) =>
        Object.entries(rec(rec(doc)['services'])).map(([name, svc]) => ({
          name: `${stack}/${name}`,
          limit: rec(svc)['mem_limit'],
        })),
      );
    };
    const isAgentOwn = (name: string): boolean => /^agent \w+\/agent$/.test(name);
    // 2 GiB each by default, whatever the service (the companion's 256m held less than its steady state)
    const all = ceilings(resolve(base));
    expect(all.filter(({ name }) => isAgentOwn(name)).length).toBeGreaterThan(0);
    const services = all.filter(({ name }) => !isAgentOwn(name));
    expect(services.map(({ limit }) => limit)).toEqual(services.map(() => '2g'));
    const names = all.map(({ name }) => name);
    for (const name of ['companion/companion', 'core/hub', 'core/gate']) expect(names).toContain(name);
    // the cluster sets it
    const set = ceilings(resolve(base, { limits__service_memory: '3g' })).filter(({ name }) => !isAgentOwn(name));
    expect(set.every(({ limit }) => limit === '3g')).toBe(true);
  });

  test("a companion runs the agent's checkout read-only", () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "helper"\nagent = "sara"\n`);
    const svc = rec(at(companionDoc(c, 0), 'services', 'companion'));
    expect(strings(svc['volumes'])).toContain('/srv/agentlab/agents/sara/workspace/companions/helper:/app:ro');
    expect(svc['restart']).toBe('unless-stopped');
    expect(svc['user']).toBe('1000:1000');
    const sara = c.agents[0];
    if (!sara) throw new Error('no sara');
    expect(companionList(c, sara)).toEqual([{ name: 'helper', display_name: 'helper' }]);
  });

  test("the containers' environment names", () => {
    const example = Bun.TOML.parse(readFileSync(EXAMPLE, 'utf8')) as Rec;
    example['companions'] = [{ name: 'helper', agent: 'admin' }];
    const c = config.resolve(example, {}, { companions: [], seeded: [] });
    const core = coreOf(c).services;
    expect(Object.keys(rec(at(core, 'gate', 'environment'))).sort()).toEqual([
      'AGENTLAB_CLUSTER',
      'GATE_ACCOUNTS_KEYS',
      'GATE_AUDIT',
      'GATE_CLUSTER',
      'GATE_FROM',
      'GATE_SECRETS',
      'TZ',
    ]);
    expect(Object.keys(rec(at(core, 'hub', 'environment'))).sort()).toEqual([
      'AGENTLAB_QUEUE',
      'HUB_APPROVAL_KEY',
      'HUB_AUDIT',
      'HUB_CONFIG',
      'HUB_DOCKET_URL',
      'TZ',
    ]);
    expect(Object.keys(rec(at(agentDoc(c, 0), 'services', 'agent', 'environment'))).sort()).toEqual([
      'AGENTLAB_AGENTS_PORT',
      'AGENTLAB_AUTH_MODE',
      'AGENTLAB_DOMAIN',
      'AGENTLAB_HUB_URL',
      'AGENTLAB_ISOLATION',
      'AGENTLAB_ON_BUSY',
      'AGENTLAB_PAIR_HOST',
      'AGENTLAB_PUBLISHED',
      'AGENTLAB_PUBLISHED_HUB',
      'AGENTLAB_QUEUE',
      'AGENTLAB_SCHEME',
      'AGENTLAB_T3_CONNECT',
      'AGENTLAB_UPDATE_HOURS',
      'AGENTLAB_UPDATE_WAIT_HOURS',
      'AGENTLAB_WAIT_NETWORK',
      'AGENT_ID',
      'AGENT_OWNER',
      'ANDROID_ENABLED',
      'ANDROID_SDK_ROOT',
      'ANDROID_SYSTEM_IMAGE',
      'TZ',
    ]);
    expect(Object.keys(rec(at(companionDoc(c, 0), 'services', 'companion', 'environment'))).sort()).toEqual([
      'AGENTLAB_QUEUE',
      'COMPANION_AGENT',
      'COMPANION_CHANNELS',
      'COMPANION_CHANNELS_KEY',
      'COMPANION_CHANNELS_QUEUE',
      'COMPANION_CHANNELS_QUEUE_KEY',
      'COMPANION_CHANNELS_URL',
      'COMPANION_ID',
      'COMPANION_NAME',
      'COMPANION_SPOOL',
      'TZ',
    ]);
  });

  test('a companion entry names it, its agent and its display name only: its chat apps are its channels', () => {
    for (const bad of ['apps = ["slack"]', 'app = "telegram"', 'kind = "telegram"']) {
      const key = bad.split(' ')[0] ?? '';
      expect(problems(`${BASE}\n[[companions]]\nname = "x"\nagent = "sara"\n${bad}\n`)).toContain(
        `unknown key '${key}'`,
      );
    }
  });

  test('one agent runs two companions side by side, each with its own queue and no bridge', () => {
    const c = resolve(
      `${BASE}\n[[companions]]\nname = "slacker"\nagent = "sara"\n` +
        '\n[[companions]]\nname = "gram"\nagent = "sara"\n',
    );
    const docs = { slacker: companionDoc(c, 0), gram: companionDoc(c, 1) };
    expect(docs.slacker).not.toEqual(docs.gram);
    const env = (n: 'slacker' | 'gram'): Rec => rec(at(docs[n], 'services', 'companion', 'environment'));
    expect([env('slacker')['COMPANION_ID'], env('gram')['COMPANION_ID']]).toEqual(['slacker', 'gram']);
    expect(new Set([env('slacker')['COMPANION_AGENT'], env('gram')['COMPANION_AGENT']])).toEqual(new Set(['sara']));
    for (const n of ['slacker', 'gram'] as const) {
      const vols = strings(at(docs[n], 'services', 'companion', 'volumes'));
      expect(vols).toContain(`/srv/agentlab/agents/sara/workspace/companions/${n}:/app:ro`);
      expect(vols).toContain(`/srv/agentlab/companions/${n}:/data`);
      expect(vols.some((v) => v.startsWith(`/srv/agentlab/secrets/companions/${n}:`))).toBe(true);
      expect(Object.keys(rec(at(docs[n], 'services'))).sort()).toEqual(['companion', 'queue']);
    }
    const sara = c.agents[0];
    if (!sara) throw new Error('no sara');
    expect(companionList(c, sara)).toEqual([
      { name: 'slacker', display_name: 'slacker' },
      { name: 'gram', display_name: 'gram' },
    ]);
    const stacks = render.stacks(c);
    expect(stacks.has('agentlab-companion-slacker') && stacks.has('agentlab-companion-gram')).toBe(true);
  });

  test('go literal', () => {
    expect(render.goLiteral('a.b+c@x.io')).toBe('a\\.b\\+c@x\\.io');
    expect(new RegExp(`^${render.goLiteral('a.b')}$`).test('a.b')).toBe(true);
    expect(new RegExp(`^${render.goLiteral('a.b')}$`).test('axb')).toBe(false);
  });

  test('every file renders', () => {
    const files = allFilesOf(cfg);
    expect(files.has('compose/agentlab-core/docker-compose.yml')).toBe(true);
    expect(files.has('compose/agentlab-agent-omar/docker-compose.yml')).toBe(true);
    expect(files.has('compose/agentlab-docket/docker-compose.yml')).toBe(true);
    expect(files.get('edge/dynamic.yml')?.startsWith('# GENERATED')).toBe(true);
  });
});

describe('Rendering: NetBird ingress', () => {
  const nb = resolve(NETBIRD);
  const edgeDoc = render.edge(nb);
  const routers = rec(at(edgeDoc, 'http', 'routers'));

  test('the edge listens on the machine’s NetBird address alone, never on a public or loopback one', () => {
    expect(strings(at(edgeServiceOf(nb), 'ports'))).toEqual([
      '100.64.1.5:80:8088',
      '100.64.1.5:8443:8090',
      '100.64.1.5:8444:8091',
    ]);
    const command = strings(at(edgeServiceOf(nb), 'command'));
    expect(command.some((x) => x.includes('websecure') || x.includes('certificatesresolvers'))).toBe(false);
  });

  test('the agents and the hub share the name, told apart by entrypoint, with the gate in front of both', () => {
    expect(nb.hub_domain).toBe(nb.domain);
    expect(at(routers, 'in-agent', 'entryPoints')).toEqual(['ingress']);
    expect(at(routers, 'in-hub', 'entryPoints')).toEqual(['hubingress']);
    for (const name of ['in-agent', 'in-hub']) expect(strings(at(routers, name, 'middlewares'))).toContain('gate');
  });

  test('no client-sent forwarding header is trusted by the gate’s check, unlike behind Cloudflare or Tailscale', () => {
    expect(at(edgeDoc, 'http', 'middlewares', 'gate', 'forwardAuth', 'trustForwardHeader')).toBe(false);
    expect(at(render.edge(resolve(ONE)), 'http', 'middlewares', 'gate', 'forwardAuth', 'trustForwardHeader')).toBe(
      true,
    );
  });

  test('the firewall drops new connections to the edge unless they come in on the NetBird interface', () => {
    const rules = render.firewall(nb);
    expect(rules).toContain(
      'iifname != "wt0" ip saddr != 10.207.0.0/16 ip daddr 10.207.0.2 tcp dport { 8088, 8090, 8091 }',
    );
    expect(rules).toContain('ct state new counter drop comment "NetBird ingress: the tunnel only"');
    // WSL's NetBird is Windows': no interface of its own to name, so no rule rather than one that cuts everyone off
    expect(
      render.firewall(resolve(NETBIRD, { auth__netbird: { address: '100.64.1.5', interface: '' } })),
    ).not.toContain('NetBird ingress');
    expect(render.firewall(resolve(ONE))).not.toContain('NetBird ingress');
  });

  test('plain http everywhere people are sent, and no Secure cookies or tailscale serve', () => {
    const env = rec(at(agentDoc(nb, 0), 'services', 'agent', 'environment'));
    expect([env['AGENTLAB_SCHEME'], env['AGENTLAB_AGENTS_PORT'], env['AGENTLAB_AUTH_MODE']]).toEqual([
      'http',
      '',
      'netbird',
    ]);
    expect(env['AGENTLAB_HUB_URL']).toBe('http://agents.example.com:8443');
    expect(render.tailnetServes(nb)).toEqual([]);
    const other = resolve(NETBIRD, { auth__netbird: { address: '100.64.1.5', port: 8080 } });
    expect(rec(at(agentDoc(other, 0), 'services', 'agent', 'environment'))['AGENTLAB_AGENTS_PORT']).toBe('8080');
  });

  test('the other modes keep their https scheme', () => {
    const env = rec(at(agentDoc(resolve(), 0), 'services', 'agent', 'environment'));
    expect([env['AGENTLAB_SCHEME'], env['AGENTLAB_AGENTS_PORT']]).toEqual(['https', '']);
  });
});

describe('Rendering: queues and Docket', () => {
  const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);

  test('every stack has its own queue: persistent, on no network, reached by its socket', () => {
    const names = render.queues(cfg).map((q) => q.name);
    for (const n of ['hub', 'docket', 'companion-leafy']) expect(names).toContain(n);
    for (const doc of [coreOf(cfg).services['queue'], at(companionDoc(cfg, 0), 'services', 'queue')]) {
      expect(at(doc, 'network_mode')).toBe('none');
      expect(JSON.stringify(at(doc, 'command'))).toContain('appendonly');
    }
    expect(strings(at(companionDoc(cfg, 0), 'services', 'queue', 'volumes'))).toContain(
      '/srv/agentlab/queues/companion-leafy:/queue',
    );
  });

  test("every queue's Valkey keeps an append-only file synced each second, so a crash loses at most a second of jobs", () => {
    const durable = (text: string): boolean => /--appendonly"?,? ?"?yes.*--appendfsync"?,? ?"?everysec/.test(text);
    const docs = [
      coreOf(cfg).services['queue'],
      at(docketOf(cfg), 'services', 'queue'),
      at(companionDoc(cfg, 0), 'services', 'queue'),
    ];
    for (const doc of docs) expect(durable(JSON.stringify(at(doc, 'command')))).toBe(true);
    const repo = `${import.meta.dir}/../../../..`;
    // the agents' own queue (supervisord in the image) and the host's (its systemd unit)
    for (const file of ['image/supervisord.conf', 'host/systemd/agentlab-queue.service']) {
      const line = readFileSync(`${repo}/${file}`, 'utf8')
        .split('\n')
        .find((l) => l.includes('valkey-server') || l.includes('@VALKEY@'));
      expect(durable(line ?? '')).toBe(true);
    }
  });

  test('the Docket stack shares a network with the hub and joins every agent', async () => {
    const doc = docketOf(cfg);
    expect(Object.keys(rec(at(doc, 'services', 'docket', 'networks')))).toEqual(['agentlab-docket']);
    expect(Object.keys(rec(at(coreOf(cfg).services, 'hub', 'networks')))).toContain('agentlab-docket');
    expect(at(doc, 'services', 'queue', 'network_mode')).toBe('none');
    expect([...render.stacks(cfg).keys()]).toContain(render.DOCKET_STACK);
    // the agents' networks are joined after each deploy, as the edge, gate and hub do
    const joined = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[1] === 'ps') return [0, String(cmd).includes('service=docket') ? 'd1' : ''];
        return [0, `running ${JSON.stringify({ 'agentlab-docket': {}, 'agentlab-sara': {} })}`];
      }),
    });
    await Effect.runPromise(stacksOver(joined).deploy.connect(cfg, new Plan(true, joined)));
    expect(OUT.changes.map((c) => c.command)).toEqual([
      ['docker', 'network', 'connect', '--alias', 'docket', 'agentlab-omar', 'd1'],
    ]);
  });
});

describe('Rendering: inside the cluster’s range the gate answers the edge alone', () => {
  const cfg = resolve(BASE);

  test('the gate is told the edge’s fixed address and the cluster’s range, and is named `gate` on the edge network only', () => {
    const services = coreOf(cfg).services;
    const edgeNetwork = rec(at(services, 'edge', 'networks', render.EDGE_NETWORK));
    expect(edgeNetwork['ipv4_address']).toBe(render.EDGE_IP);
    expect(at(services, 'gate', 'environment', 'GATE_FROM')).toBe(render.EDGE_IP);
    expect(at(services, 'gate', 'environment', 'GATE_CLUSTER')).toBe(render.AGENTLAB_NET);
    expect(at(services, 'gate', 'networks')).toEqual({ [render.EDGE_NETWORK]: { aliases: ['gate'] } });
  });

  test('joining the gate to an agent network gives it no alias, so the edge never finds it there', async () => {
    const joined = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[1] === 'ps') return [0, String(cmd).includes('service=gate') ? 'g1' : ''];
        return [0, `running ${JSON.stringify({ [render.EDGE_NETWORK]: {} })}`];
      }),
    });
    await Effect.runPromise(stacksOver(joined).deploy.connect(cfg, new Plan(true, joined)));
    const commands = OUT.changes.map((c) => c.command);
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) expect(command).toEqual(['docker', 'network', 'connect', expect.any(String), 'g1']);
  });
});

describe('Rendering: code from the release', () => {
  const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
  const mount = '/opt/agentlab/releases:/opt/agentlab/releases:ro';

  test('the gate, hub and Docket start their program from the release mounted into them, not from the image', () => {
    const gate = rec(coreOf(cfg).services['gate']);
    const hub = rec(coreOf(cfg).services['hub']);
    const docket = rec(at(docketOf(cfg), 'services', 'docket'));
    for (const [service, entry] of [
      [gate, 'gate'],
      [hub, 'hub'],
      [docket, 'docket'],
    ] as const) {
      expect(strings(service['volumes'])).toContain(mount);
      expect(service['working_dir']).toBe('/opt/agentlab/releases/current');
      expect(service['command']).toEqual(['bun', `/opt/agentlab/releases/current/apps/backend/src/entry/${entry}.ts`]);
    }
  });

  test('an agent on our image mounts the release for its Accounts app and commands; one on its own image does not', () => {
    expect(strings(at(agentDoc(cfg, 0), 'services', 'agent', 'volumes'))).toContain(mount);
    const own = resolve(BASE.replace('id = "omar"', 'id = "omar"\nimage = "example/own:1"'));
    const omar = own.agents.findIndex((a) => a.id === 'omar');
    expect(strings(at(agentDoc(own, omar), 'services', 'agent', 'volumes'))).not.toContain(mount);
  });

  test("a person's channels service starts from the release too, and keeps its umask", () => {
    const service = rec(
      at(channels.stack(cfg, Effect.runSync(rendering.reads(cfg)), 'sara-example-com'), 'services', 'channels'),
    );
    expect(strings(service['volumes'])).toContain(mount);
    expect(service['working_dir']).toBe('/opt/agentlab/releases/current');
    expect(strings(service['entrypoint']).at(-1)).toBe(
      'umask 007 && exec bun /opt/agentlab/releases/current/apps/backend/src/entry/channels.ts',
    );
  });
});

describe('Migration (rendering)', () => {
  test('the services stop on SIGTERM', () => {
    const services = coreOf(resolve(ONE)).services;
    expect(at(services, 'hub', 'init')).toBe(true);
    expect(at(services, 'gate', 'init')).toBe(true);
  });

  test('phone pushes and hub state on the host', () => {
    const hub = coreOf(resolve(ONE)).services['hub'];
    expect(rec(at(hub, 'environment'))).not.toHaveProperty('BARK_URL');
    expect(strings(at(hub, 'volumes'))).toContain('/srv/agentlab/hub/data:/data');
    expect(coreOf(resolve(ONE))).not.toHaveProperty('volumes');
    const cfg = resolve(ONE, {
      hub__bark_url: 'http://host.docker.internal:7192/',
      hub__bark_public: 'http://phone:7192',
    });
    const h = coreOf(cfg).services['hub'];
    expect(at(h, 'environment', 'BARK_URL')).toBe('http://host.docker.internal:7192');
    expect(at(h, 'environment', 'BARK_PUBLIC')).toBe('http://phone:7192');
    expect(strings(at(h, 'extra_hosts'))).toContain('host.docker.internal:host-gateway');
    expect(JSON.parse(config.toJson(cfg))).not.toHaveProperty('bark');
    expect(problems(ONE, { hub__bark_url: 'host:7192' })).toContain('bark_url');
    expect(render.stacks(cfg).has('agentlab-bark')).toBe(false); // a Bark server elsewhere: none of agentlab's own
  });

  test('agentlab can run the Bark server itself in a stack of its own', () => {
    const cfg = resolve(ONE, { hub__bark_port: 7192, hub__bark_public: 'http://phone:7192' });
    expect([...render.stacks(cfg).keys()].slice(0, 2)).toEqual(['agentlab-core', 'agentlab-bark']);
    expect(coolify.environmentOf('bark', null, cfg)).toBe('core');
    const bark = rec(at(barkOf(cfg), 'services', 'bark'));
    expect(bark['ports']).toEqual(['7192:8080']); // every interface: the phone registers with it directly
    expect(strings(bark['volumes'])).toContain('/srv/agentlab/bark:/data');
    expect(bark).not.toHaveProperty('entrypoint');
    expect(at(coreOf(cfg).services, 'hub', 'environment', 'BARK_URL')).toBe('http://host.docker.internal:7192');
    expect(allFilesOf(cfg).has('compose/agentlab-bark/docker-compose.yml')).toBe(true);
    expect(problems(ONE, { hub__bark_port: 70000 })).toContain('[hub] bark_port: 70000 is not a port number');
  });

  test('on a private network Bark is a private name with no gate and no open port', () => {
    const cfg = resolve(HTTPS, { hub__bark_port: 7192, cloudflare__zone: 'example.com' });
    expect(cfg.bark.hostname).toBe('bark.example.com');
    expect(cfg.bark.public).toBe('https://bark.example.com');
    expect(cfg.bark.url).toBe('http://bark:8080');
    expect(render.privateNames(cfg)).toContain('bark.example.com');
    expect(privateHosts(cfg)).not.toContain('bark.example.com');
    expect(render.publicHosts(cfg)).not.toContain('bark.example.com');
    expect(strings(at(coreOf(cfg).services, 'cloudflared', 'extra_hosts'))).toContain(
      `bark.example.com:${render.EDGE_IP}`,
    );
    const bark = barkOf(cfg);
    expect(at(bark, 'services', 'bark', 'ports')).toEqual(['127.0.0.1:7192:8080']);
    expect(at(bark, 'services', 'bark', 'networks')).toEqual({ 'agentlab-edge': { aliases: ['bark'] } });
    expect(at(bark, 'networks')).toEqual({ 'agentlab-edge': { external: true, name: 'agentlab-edge' } });
    const dynamic = at(render.edge(cfg), 'http');
    const router = rec(at(dynamic, 'routers', 'bark'));
    expect(router['rule']).toBe('Host(`bark.example.com`)');
    expect(router['entryPoints']).toEqual(['websecure']);
    expect(router['tls']).toEqual({ certResolver: 'le', domains: [{ main: '*.example.com' }] });
    expect(router['middlewares']).toEqual(['strip']);
    expect(at(dynamic, 'services', 'bark', 'loadBalancer', 'servers')).toEqual([{ url: 'http://bark:8080' }]);
    const plain = resolve(BASE, { hub__bark_port: 7192, hub__bark_hostname: 'push.example.com' });
    expect(plain.bark.public).toBe('http://push.example.com');
    expect(at(render.edge(plain), 'http', 'routers', 'bark', 'entryPoints')).toEqual(['ingress']);
    expect(resolve(BASE, { hub__bark_port: 7192 }).bark.hostname).toBe('bark.example.com');
    expect(problems(BASE, { hub__bark_port: 7192, hub__bark_hostname: 'agents-hub.example.com' })).toContain(
      'collides',
    );
    expect(problems(BASE, { hub__bark_hostname: 'bark.example.com' })).toContain('needs bark_port');
    expect(problems(PUBLIC, { hub__bark_port: 7192, hub__bark_hostname: 'bark.example.com' })).toContain(
      'needs bark_port',
    );
    expect(resolve(PUBLIC, { hub__bark_port: 7192 }).bark.hostname).toBe('');
  });

  test("the hub mounts each agent's companion folder read-only, and nothing else of the agent", () => {
    const hub = coreOf(resolve(ONE)).services['hub'];
    const mounts = strings(at(hub, 'volumes')).filter((v) => v.includes('/srv/agentlab/agents'));
    expect(mounts).toEqual([
      '/srv/agentlab/agents/sara/workspace/.companion:/srv/agentlab/agents/sara/workspace/.companion:ro',
      '/srv/agentlab/agents/omar/workspace/.companion:/srv/agentlab/agents/omar/workspace/.companion:ro',
    ]); // its T3 is its Accounts app's: never its home, the host agent's home or the backups the pool holds
    expect(at(hub, 'tmpfs')).toBeUndefined();
    const pp = coreOf(resolve(ONE, { storage__mode: 'per-person' })).services['hub'];
    expect(strings(at(pp, 'volumes')).filter((v) => v.includes('/srv/agentlab/people'))).toEqual([
      '/srv/agentlab/people/sara-example-com/sara/workspace/.companion:/srv/agentlab/people/sara-example-com/sara/workspace/.companion:ro',
      '/srv/agentlab/people/sara-example-com/omar/workspace/.companion:/srv/agentlab/people/sara-example-com/omar/workspace/.companion:ro',
    ]);
  });

  test("tailscale's hub address carries its port", () => {
    const one = ONE.replace('hub_domain = "agents-hub.example.com"\n', '');
    const c = resolve(one);
    expect(at(agentDoc(c, 0), 'services', 'agent', 'environment', 'AGENTLAB_HUB_URL')).toBe(
      'https://agents.example.com:8443',
    );
    const published = agentDoc(resolve(one, { hub__publish: 7190 }), 0);
    expect(at(published, 'services', 'agent', 'environment', 'AGENTLAB_HUB_URL')).toBe(
      'http://agents.example.com:7190',
    );
    const cf = resolve();
    expect(at(agentDoc(cf, 0), 'services', 'agent', 'environment', 'AGENTLAB_HUB_URL')).toBe(
      'https://agents-hub.example.com',
    );
  });
});

describe('Yaml', () => {
  test('ambiguous strings are quoted', () => {
    const out = yaml.dump({ a: 'yes', b: '8080:80', c: 'plain', d: true, e: [], f: [{ x: 1, z: 'n' }] });
    expect(out).toContain('a: "yes"');
    expect(out).toContain('b: "8080:80"');
    expect(out).toContain('c: plain');
    expect(out).toContain('d: true');
    expect(out).toContain('e: []');
    expect(out).toContain('  - x: 1\n    z: "n"');
    expect(yaml.dump({ y: 1 })).toContain('"y": 1');
  });
});

describe('TomlEdits', () => {
  const TEXT = `# keep me
[auth]
mode = "cloudflare-access"   # how people sign in

[auth.cloudflare]
team = "example"
audience = ""                # filled in by setup

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"   # the second
owner = "omar@example.com"

# about android
[android]
enabled = true
`;
  const agentsOf = (text: string): Rec[] => (Bun.TOML.parse(text) as { agents: Rec[] }).agents;

  test('add after the last agent', () => {
    const out = tomledit.addAgent(TEXT, 'lina', 'lina@example.com');
    expect(agentsOf(out).map((a) => a['id'])).toEqual(['sara', 'omar', 'lina']);
    expect(out.indexOf('id = "lina"')).toBeLessThan(out.indexOf('# about android'));
  });

  test('remove keeps the comments of the next section', () => {
    const out = tomledit.removeAgent(TEXT, 'omar');
    expect(agentsOf(out).map((a) => a['id'])).toEqual(['sara']);
    expect(out).toContain('# about android');
    expect(out).toContain('# keep me');
    expect(() => tomledit.removeAgent(TEXT, 'nobody')).toThrow();
  });

  test("remove takes the agent's own subtables", () => {
    const text = TEXT.replace(
      'owner = "sara@example.com"\n',
      'owner = "sara@example.com"\n\n[agents.publish]\nt3 = 7101\n',
    );
    const out = tomledit.removeAgent(text, 'sara');
    expect(out).not.toContain('7101');
    expect(agentsOf(out).map((a) => a['id'])).toEqual(['omar']);
    expect(agentsOf(tomledit.removeAgent(text, 'omar'))[0]?.['publish']).toEqual({ t3: 7101 });
  });

  test('agent limits are set and dropped', () => {
    const added = tomledit.addAgent(TEXT, 'lina', 'lina@example.com', { memory: '8g', cpus: 2 });
    expect(agentsOf(added)[2]).toEqual({ id: 'lina', owner: 'lina@example.com', memory: '8g', cpus: 2 });
    const out = tomledit.setAgentKey(TEXT, 'omar', 'memory', '16g');
    expect(agentsOf(out)[1]?.['memory']).toBe('16g');
    const again = tomledit.setAgentKey(out, 'omar', 'memory', '20g');
    expect(again.split('memory =').length - 1).toBe(1);
    expect(agentsOf(tomledit.setAgentKey(again, 'omar', 'memory', null))[1]).not.toHaveProperty('memory');
    expect(again).toContain('# the second');
    expect(() => tomledit.setAgentKey(TEXT, 'nobody', 'cpus', 2)).toThrow();
  });

  test("an agent's limit goes in its own block, not in its [agents.publish]", () => {
    const text = TEXT.replace(
      'owner = "sara@example.com"\n',
      'owner = "sara@example.com"\n# its ports\n[agents.publish]\nt3 = 7101\ncpus = 7102\n',
    );
    const out = tomledit.setAgentKey(text, 'sara', 'cpus', 2);
    expect(agentsOf(out)[0]?.['cpus']).toBe(2);
    expect(agentsOf(out)[0]?.['publish']).toEqual({ t3: 7101, cpus: 7102 });
    expect(agentsOf(tomledit.setAgentKey(out, 'sara', 'cpus', null))[0]?.['publish']).toEqual({ t3: 7101, cpus: 7102 });
  });

  test('set key keeps the comment', () => {
    const out = tomledit.setKey(TEXT, 'auth.cloudflare', 'audience', 'abc123');
    expect(out).toContain('audience = "abc123"                # filled in by setup');
    expect(at(Bun.TOML.parse(out), 'auth', 'cloudflare', 'audience')).toBe('abc123');
    expect(at(Bun.TOML.parse(tomledit.setKey(TEXT, 'backups', 'keep_days', 7)), 'backups', 'keep_days')).toBe(7);
  });
});
