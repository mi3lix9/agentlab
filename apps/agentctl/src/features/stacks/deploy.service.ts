// Networks and stack deploys (plain Compose or Coolify): bringing stacks up to their rendered files and waiting for them.
// Where a stack lives and what its deploy is told by is utils/deploy.ts.
import { CallError, type Call, type Input, type Output } from '@agentlab/core';
import { KEY_HEADER } from '@agentlab/core/accounts';
import { runtime } from '@agentlab/core/runtime';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { Context, Effect, Layer } from 'effect';
import type { Fails } from '@/core/utils/calling.ts';
import { readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Failed, isObject, str, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { StacksCoolifyService, type StacksCoolify } from './coolify.service.ts';
import { StacksImagesService, type StacksImages } from './images.service.ts';
import * as channels from './utils/channels.ts';
import type { StackKind } from './utils/coolify.ts';
import {
  agentOf,
  ASK_T3_S,
  changedFrom,
  composeFile,
  composeImages,
  DEPLOYED,
  deployedThisRun,
  GONE,
  isUp,
  LABEL,
  LEFTOVER,
  marker,
  networks,
  nameAndPolicy,
  observation,
  parseLook,
  parseRows,
  PULL_S,
  Reason,
  rendered,
  SETTLE_S,
  SETTLE_TRIES,
  SETTLE_WAIT_S,
  stackFolder,
  STUCK_S,
  T3,
  withTag,
  type ContainerRow,
  type Look,
  type Seen,
} from './utils/deploy.ts';
import { builtHere } from './utils/images.ts';
import * as render from './utils/render.ts';

export interface SettleOptions {
  timeoutS?: number;
  onStuck?: (names: string[]) => Effect.Effect<void, Fails>;
}

export interface StacksDeploy {
  // whether the rendered text differs from what the last deploy left (a stack never deployed counts as changed)
  changedSinceDeploy(cfg: Cluster, stack: string, text: string): Effect.Effect<boolean>;
  markDeployed(cfg: Cluster, stack: string, text: string): Effect.Effect<void>;
  // fixed subnets (the firewall names each agent's address); the agent is always .2
  ensureNetworks(cfg: Cluster, plan: Plan): Effect.Effect<void, Fails>;
  // the compose project a stack runs as (its Coolify service's uuid under Coolify)
  project(cfg: Cluster, stack: string): Effect.Effect<string>;
  // the ids of a stack's (or one of its services') running containers, or all of them
  containers(cfg: Cluster, stack: string, service?: string, allStates?: boolean): Effect.Effect<string[], Fails>;
  // run `effect` with whyDeploy and staleImages reading one look at the host, taken when first asked and again after any deploy
  observing<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  // image tags that name another image than running containers use; by id, since a cached build keeps its old creation time
  staleImages(cfg: Cluster, stack: string): Effect.Effect<string[], Fails>;
  // the agent's own answer about its T3, or why there is none
  askT3<C extends Call>(
    cfg: Cluster,
    agent: AgentCfg,
    spec: C,
    input: Input<C>,
  ): Effect.Effect<Output<C> | string, Fails>;
  // whether a T3 turn is in progress; a stopped agent is idle, one that can't answer counts as busy
  agentBusy(cfg: Cluster, agent: AgentCfg): Effect.Effect<boolean, Fails>;
  // whether and why the stack deploys; a changed image restarts an agent only while idle, unless forced
  whyDeploy(cfg: Cluster, stack: string, text: string, force?: boolean): Effect.Effect<Reason, Fails>;
  // bring one stack up to its rendered file and current images; true when it was (or would be) deployed
  deploy(
    cfg: Cluster,
    stack: string,
    kind: StackKind,
    key: string | null,
    plan: Plan,
    force?: boolean,
  ): Effect.Effect<boolean, Fails>;
  // wait until every service runs in a container from this render; fail with their states otherwise. When an old
  // container still stands STUCK_S in with no new one made for its service, onStuck(the names) gets one go at it
  settle(cfg: Cluster, stack: string, kind: StackKind, text: string, opts?: SettleOptions): Effect.Effect<void, Fails>;
  // docker rm -f; when the runtime never reports the container's exit (a task stuck in the kernel), its shim is killed first
  forceRemove(name: string): Effect.Effect<void, Fails>;
  // '' when the container is observed running the image its tag names now, else why not
  imageLag(name: string): Effect.Effect<string, Fails>;
  dockerError(name: string): Effect.Effect<string, Fails>;
  // '' when `image` is on the host or was just pulled, else why the deploy cannot have it
  obtainImage(image: string): Effect.Effect<string, Fails>;
  stackContainers(cfg: Cluster, stack: string): Effect.Effect<ContainerRow[], Fails>;
  // the service's status in Coolify (running:healthy, starting:unhealthy, ...); '' when Coolify doesn't deploy this stack
  // or doesn't answer
  coolifyState(cfg: Cluster, stack: string): Effect.Effect<string>;
  // '; Coolify reports ...' for a failure message, when Coolify deploys this stack and answers
  coolifyStatus(cfg: Cluster, stack: string): Effect.Effect<string>;
  // [container, its networks] of a stack's service, read again while a recreate is under way
  serviceNetworks(
    cfg: Cluster,
    stack: string,
    service: string,
  ): Effect.Effect<[string, Record<string, unknown>][], Fails>;
  // connect the edge, gate, hub and Docket to every agent network; recreates drop this, so it reruns every apply
  connect(cfg: Cluster, plan: Plan): Effect.Effect<void, Fails>;
  // keep each agent container on its own network only (Coolify adds one; the firewall knows only agentlab-<id>)
  isolate(cfg: Cluster, plan: Plan, agents?: AgentCfg[]): Effect.Effect<void, Fails>;
  stop(cfg: Cluster, stack: string, plan: Plan): Effect.Effect<void, Fails>;
  // start agentlab's long-running containers that are stopped
  revive(cfg: Cluster, plan: Plan, only?: ReadonlySet<string>): Effect.Effect<void, Fails>;
  start(cfg: Cluster, stack: string, plan: Plan): Effect.Effect<void, Fails>;
  // stop and delete a stack's containers (never its data)
  remove(cfg: Cluster, stack: string, plan: Plan): Effect.Effect<void, Fails>;
  removeNetwork(name: string, plan: Plan): Effect.Effect<void, Fails>;
  // retried: Coolify deletes a stack in the background, so its containers can still be leaving
  disconnectAndRemove(name: string, tries?: number): Effect.Effect<void, Fails>;
  // rendered stacks no longer in the config (an agent or companion removed by hand from cluster.toml)
  orphans(cfg: Cluster): Effect.Effect<string[]>;
  // whether this run deployed the stack (Coolify is starting its containers itself)
  deployedThisRun(stack: string): Effect.Effect<boolean>;
  // whether this run deployed any stack
  deployedAny: Effect.Effect<boolean>;
  // the fixed networks: [name, bridge, subnet]
  networks(cfg: Cluster): [string, string, string][];
}

export class StacksDeployService extends Context.Service<StacksDeployService, StacksDeploy>()(
  'agentlab/stacks/StacksDeployService',
) {
  static make(util: UtilApi, coolify: StacksCoolify, images: StacksImages): StacksDeploy {
    const project = (cfg: Cluster, stack: string): Effect.Effect<string> =>
      cfg.deploy === 'coolify'
        ? Effect.map(coolify.stackUuid(stackFolder(cfg, stack)), (uuid) => uuid ?? stack)
        : Effect.succeed(stack);

    const containers = (
      cfg: Cluster,
      stack: string,
      service?: string,
      allStates = false,
    ): Effect.Effect<string[], Fails> =>
      Effect.gen(function* listing() {
        const cmd = [
          'docker',
          'ps',
          '-q',
          '--filter',
          `label=com.docker.compose.project=${yield* project(cfg, stack)}`,
        ];
        if (service) cmd.push('--filter', `label=com.docker.compose.service=${service}`);
        if (allStates) cmd.splice(2, 0, '-a');
        const [rc, out] = yield* util.run(cmd, { check: false });
        return rc === 0 ? out.split(/\s+/).filter(Boolean) : []; // Docker's error (or a missing docker) names no container
      });

    const changedSinceDeploy = (cfg: Cluster, stack: string, text: string): Effect.Effect<boolean> =>
      Effect.map(util.readText(marker(cfg, stack)), (seen) => changedFrom(seen, text));

    const markDeployed = (cfg: Cluster, stack: string, text: string): Effect.Effect<void> =>
      Effect.sync(() => {
        writeFileSync(marker(cfg, stack), sha256Hex(text));
      });

    const ensureNetworks = (cfg: Cluster, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* ensuring() {
        for (const [name, bridge, subnet] of networks(cfg)) {
          const [rc, out] = yield* util.run(
            ['docker', 'network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', name],
            { check: false },
          );
          if (rc === 0) {
            if (!out.split(/\s+/).includes(subnet)) {
              yield* util.warn(
                `network ${name} exists with subnet ${out.trim() || '?'}, not ${subnet}: remove it (its ` +
                  'containers first) and apply again, or the firewall rules miss this agent',
              );
            }
            continue;
          }
          const base = subnet.slice(0, subnet.lastIndexOf('.'));
          yield* plan.change(`create network ${name} (${subnet})`, [
            'docker',
            'network',
            'create',
            '--label',
            `${LABEL}=${cfg.name}`,
            '--subnet',
            subnet,
            '--gateway',
            `${base}.1`,
            '--ip-range',
            `${base}.128/25`,
            '-o',
            `com.docker.network.bridge.name=${bridge}`,
            name,
          ]);
        }
        // each person's channels network: their service, their companions and the hub; no agent, so no fixed subnet
        for (const who of channels.people(cfg)) {
          const name = channels.networkOf(who);
          if ((yield* util.run(['docker', 'network', 'inspect', name], { check: false }))[0] === 0) continue;
          yield* plan.change(`create network ${name}`, [
            'docker',
            'network',
            'create',
            '--label',
            `${LABEL}=${cfg.name}`,
            name,
          ]);
        }
      });

    // every container and image tag, looked at once
    const lookAtHost = (): Effect.Effect<Look | null, Fails> =>
      Effect.gen(function* looking() {
        const [prc, ids] = yield* util.run(['docker', 'ps', '-aq', '--no-trunc'], { check: false });
        if (prc !== 0) return null;
        const all = ids.split(/\s+/).filter(Boolean);
        const format =
          '{{.Id}}\t{{index .Config.Labels "com.docker.compose.project"}}\t{{.State.Running}}\t{{.Config.Image}}\t{{.Image}}';
        let inspected = '';
        if (all.length) {
          const [irc, out] = yield* util.run(['docker', 'inspect', '-f', format, ...all], { check: false });
          if (irc !== 0) return null; // one went meanwhile: ask about each as before
          inspected = out;
        }
        const [lrc, listing] = yield* util.run(
          ['docker', 'image', 'ls', '--no-trunc', '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}'],
          { check: false },
        );
        if (lrc !== 0) return null;
        return parseLook(inspected, listing);
      });

    const observing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        observation.looking = { look: null };
        return effect;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            observation.looking = null;
          }),
        ),
      );

    const forgetLook = (): void => {
      if (observation.looking) observation.looking.look = null;
    };

    const seen = (): Effect.Effect<Look | null, Fails> =>
      Effect.gen(function* observed() {
        const looking = observation.looking;
        if (!looking) return null;
        looking.look ??= yield* lookAtHost();
        return looking.look;
      });

    // the containers of a stack from the look, or null without one
    const stackSeen = (cfg: Cluster, stack: string, allStates: boolean): Effect.Effect<Seen[] | null, Fails> =>
      Effect.gen(function* stacking() {
        const look = yield* seen();
        if (!look) return null;
        const name = yield* project(cfg, stack);
        return look.containers.filter((c) => c.project === name && (allStates || c.running));
      });

    const imageLag = (name: string): Effect.Effect<string, Fails> =>
      Effect.gen(function* lagging() {
        const [rc, out] = yield* util.run(['docker', 'inspect', '-f', '{{.Config.Image}}\t{{.Image}}', name], {
          check: false,
        });
        const [ref = '', has = ''] = out.trim().split('\t');
        if (rc !== 0 || !ref || !has) return 'its image cannot be read';
        const [irc, id] = yield* util.run(['docker', 'image', 'inspect', '-f', '{{.Id}}', ref], { check: false });
        if (irc !== 0) return `its image ${ref} ${GONE}`;
        return id.trim() === has ? '' : `runs an older ${ref}`;
      });

    const staleImages = (cfg: Cluster, stack: string): Effect.Effect<string[], Fails> =>
      Effect.gen(function* stale() {
        const look = yield* seen();
        const lagOf = (c: Seen): Effect.Effect<string, Fails> =>
          Effect.gen(function* lag() {
            const id = look?.tags.get(withTag(c.ref) ?? '');
            if (id === undefined) return yield* imageLag(c.id); // gone, or named by its digest: Docker says which
            return id === c.image ? '' : `runs an older ${c.ref}`;
          });
        const rows = yield* stackSeen(cfg, stack, false);
        const lags = rows
          ? yield* Effect.forEach(rows, lagOf)
          : yield* Effect.forEach(yield* containers(cfg, stack), imageLag);
        const out = new Set<string>();
        for (const lag of lags) if (lag.startsWith('runs an older ')) out.add(lag.slice('runs an older '.length));
        return [...out].sort();
      });

    const askT3 = <C extends Call>(
      cfg: Cluster,
      agent: AgentCfg,
      spec: C,
      input: Input<C>,
    ): Effect.Effect<Output<C> | string, Fails> =>
      Effect.gen(function* asking() {
        const first = (yield* containers(cfg, `agentlab-agent-${agent.id}`, 'agent'))[0];
        if (!first) return T3.STOPPED;
        const key = ((yield* util.readText(`${cfg.data}/${render.ACCOUNTS_KEYS_DIR}/${agent.id}.key`)) ?? '').trim();
        const asked = curl(spec, input, `http://127.0.0.1:${render.PORTS.accounts}`, { [KEY_HEADER]: key }, ASK_T3_S);
        const ran = yield* util
          .run(['docker', 'exec', '-i', '-u', 'agent', first, ...asked.argv], {
            check: false,
            timeout: ASK_T3_S + 5,
            input: asked.stdin,
          })
          .pipe(Effect.catchTag('TimeoutExpired', () => Effect.succeed(undefined)));
        if (!ran) return T3.UNREADABLE;
        const [rc, out] = ran;
        return yield* Effect.sync(() => {
          try {
            return answer(spec, rc, out);
          } catch (error) {
            return error instanceof CallError && error.status === 409 ? error.message : T3.UNREADABLE;
          }
        });
      });

    const agentBusy = (cfg: Cluster, agent: AgentCfg): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* busy() {
        const got = yield* askT3(cfg, agent, runtime.busy, {});
        if (got === T3.STOPPED) return false;
        return typeof got === 'object' ? got.busy : true;
      });

    const whyDeploy = (cfg: Cluster, stack: string, text: string, force = false): Effect.Effect<Reason, Fails> =>
      Effect.gen(function* why() {
        if (force) return new Reason('asked');
        if (yield* changedSinceDeploy(cfg, stack, text)) return new Reason('changed');
        // Stopped containers count as deployed, so apply never restarts a companion stopped on purpose.
        const known = (yield* stackSeen(cfg, stack, true)) ?? (yield* containers(cfg, stack, undefined, true));
        if (!known.length) return new Reason('stopped');
        const stale = yield* staleImages(cfg, stack);
        if (!stale.length) return new Reason('current');
        const agent = agentOf(cfg, stack);
        if (agent && (yield* agentBusy(cfg, agent))) return new Reason('busy', agent.id);
        return new Reason('newer', stale.join(', '));
      });

    const stackContainers = (cfg: Cluster, stack: string): Effect.Effect<ContainerRow[], Fails> =>
      Effect.gen(function* rows() {
        const fmt =
          '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "agentlab.rendered"}}';
        const cmd = [
          'docker',
          'ps',
          '-a',
          '--filter',
          `label=com.docker.compose.project=${yield* project(cfg, stack)}`,
          '--format',
          fmt,
        ];
        return parseRows((yield* util.run(cmd, { check: false }))[1]);
      });

    const coolifyState = (cfg: Cluster, stack: string): Effect.Effect<string> =>
      Effect.gen(function* stating() {
        const uuid = cfg.deploy === 'coolify' ? yield* coolify.stackUuid(stackFolder(cfg, stack)) : null;
        if (!uuid) return '';
        return yield* coolify
          .api(cfg)
          .call('GET', `/services/${uuid}`)
          .pipe(
            Effect.map((got) => (isObject(got) ? str(got['status']) : '')),
            Effect.catch(() => Effect.succeed('')),
          );
      });

    const coolifyStatus = (cfg: Cluster, stack: string): Effect.Effect<string> =>
      Effect.map(coolifyState(cfg, stack), (status) => (status ? `; Coolify reports the service as ${status}` : ''));

    const dockerError = (name: string): Effect.Effect<string, Fails> =>
      Effect.map(util.run(['docker', 'inspect', '-f', '{{.State.Error}}', name], { check: false }), ([rc, out]) =>
        rc === 0 ? out.trim() : '',
      );

    const obtainImage = (image: string): Effect.Effect<string, Fails> =>
      Effect.gen(function* obtaining() {
        if (yield* images.present(image)) return '';
        if (builtHere(image)) return `${image} is not on this host, and only a build makes it (agentctl images build)`;
        yield* util.say(`  pulling ${image}`);
        const pulled = yield* util
          .run(['docker', 'pull', '-q', image], { check: false, timeout: PULL_S })
          .pipe(Effect.catchTag('TimeoutExpired', () => Effect.succeed(undefined)));
        if (!pulled) return `${image} is not on this host, and pulling it took over ${PULL_S} s`;
        const [rc, out] = pulled;
        return rc === 0 ? '' : `${image} is not on this host and cannot be pulled: ${out.trim().slice(-300)}`;
      });

    const forceRemove = (name: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* removing() {
        const remove = util
          .run(['docker', 'rm', '-f', name], { check: false, timeout: 120 })
          .pipe(Effect.catchTag('TimeoutExpired', () => Effect.succeed<[number, string]>([1, 'docker rm timed out'])));
        if ((yield* remove)[0] === 0) return;
        const cid = (yield* util.run(['docker', 'inspect', '-f', '{{.Id}}', name], { check: false }))[1].trim();
        if (!/^[0-9a-f]{64}$/.test(cid)) return;
        const pids = (yield* util.run(['pgrep', '-f', `containerd-shim-runc-v2 .*-id ${cid}`], {
          check: false,
        }))[1].split(/\s+/);
        for (const pid of pids.filter(Boolean)) yield* util.run(['kill', '-9', pid], { check: false });
        const [rc, out] = yield* remove;
        if (rc)
          return yield* new Failed(
            `${name} cannot be removed even with its shim gone (${out.slice(-300)}); the host needs a reboot`,
          );
        yield* util.warn(
          `${name} would not stop (a process stuck in the kernel), so its shim was killed to remove it; that process ` +
            'stays until the host reboots',
        );
      });

    const isolate = (cfg: Cluster, plan: Plan, agents?: AgentCfg[]): Effect.Effect<void, Fails> =>
      Effect.gen(function* isolating() {
        for (const a of agents ?? cfg.agents) {
          for (const [cid, joined] of yield* serviceNetworks(cfg, `agentlab-agent-${a.id}`, 'agent')) {
            for (const net of Object.keys(joined)
              .filter((n) => n !== render.network(a.id))
              .sort()) {
              yield* plan.change(`take agent ${a.id} off ${net}`, ['docker', 'network', 'disconnect', net, cid]);
            }
          }
        }
      });

    const serviceNetworks = (
      cfg: Cluster,
      stack: string,
      service: string,
    ): Effect.Effect<[string, Record<string, unknown>][], Fails> =>
      Effect.gen(function* networking() {
        for (let i = 0; i < SETTLE_TRIES; i++) {
          const out: [string, Record<string, unknown>][] = [];
          let stale = false;
          for (const cid of yield* containers(cfg, stack, service)) {
            const [rc, text] = yield* util.run(
              ['docker', 'inspect', '-f', '{{.State.Status}} {{json .NetworkSettings.Networks}}', cid],
              { check: false },
            );
            const [status = '', nets = ''] = text.trim().split(/ (.*)/s);
            // one being removed (Coolify replacing it) can't join a network; wait for its successor
            if (rc || status === 'removing' || status === 'dead') {
              stale = true;
              break;
            }
            const parsed = yield* Effect.sync((): unknown => JSON.parse(nets || '{}'));
            out.push([cid, isObject(parsed) ? parsed : {}]);
          }
          if (!stale) return out;
          yield* util.sleep(SETTLE_WAIT_S);
        }
        return yield* new Failed(
          `${stack} ${service} kept changing under agentctl for ${SETTLE_TRIES * SETTLE_WAIT_S} s; run apply again`,
        );
      });

    const connect = (cfg: Cluster, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* connecting() {
        const joiners: [string, string, string | null][] = [
          ['agentlab-core', 'edge', null],
          ['agentlab-core', 'gate', null], // no alias: the edge must find `gate` on the edge network, where it is let in
          ['agentlab-core', 'hub', 'hub'],
          [render.DOCKET_STACK, 'docket', 'docket'],
        ];
        for (const [stack, service, alias] of joiners) {
          for (const [cid, joined] of yield* serviceNetworks(cfg, stack, service)) {
            for (const a of cfg.agents) {
              const net = render.network(a.id);
              if (net in joined) continue;
              const cmd = ['docker', 'network', 'connect', ...(alias ? ['--alias', alias] : []), net, cid];
              yield* plan.change(`connect ${service} to ${net}`, cmd);
            }
          }
        }
        // the hub manages each person's channels on their channels network
        for (const [cid, joined] of yield* serviceNetworks(cfg, 'agentlab-core', 'hub')) {
          for (const who of channels.people(cfg)) {
            const net = channels.networkOf(who);
            if (net in joined) continue;
            yield* plan.change(`connect hub to ${net}`, ['docker', 'network', 'connect', '--alias', 'hub', net, cid]);
          }
        }
      });

    const settle = (
      cfg: Cluster,
      stack: string,
      kind: StackKind,
      text: string,
      opts: SettleOptions = {},
    ): Effect.Effect<void, Fails> =>
      Effect.gen(function* settling() {
        const timeoutS = opts.timeoutS ?? SETTLE_S;
        let onStuck = opts.onStuck;
        const want = render.renderedDigest(text);
        const wanted = composeImages(text);
        const services = new Set(wanted.keys());
        const obtained = new Map<string, string>(); // image -> obtainImage's answer, asked once per settle
        const start = yield* util.now;
        const deadline = start + timeoutS;
        let said = '';
        let broken: [string, string][] = [];
        let rows: ContainerRow[] = [];
        let lags = new Map<string, string>();
        let pause = 1; // a stack is often up within seconds: look again soon, then every 5 s
        for (;;) {
          rows = yield* stackContainers(cfg, stack);
          lags = new Map(
            yield* Effect.forEach(
              rows.filter((r) => !LEFTOVER.test(r.name)),
              (r) => Effect.map(imageLag(r.name), (lag): [string, string] => [r.name, lag]),
            ),
          );
          const current = (r: ContainerRow): boolean =>
            !LEFTOVER.test(r.name) && (!want || r.rendered === want) && !lags.get(r.name);
          const ours = rows.filter(current);
          const made = new Set(ours.map((r) => r.service));
          const old = rows
            .filter((r) => !LEFTOVER.test(r.name) && !current(r) && !made.has(r.service))
            .map((r) => r.name);
          const states = rows.map((r) => `${r.name} ${r.state}`).join(', ') || 'no containers';
          const progress = `${states}; Coolify: ${(yield* coolifyState(cfg, stack)) || '-'}`;
          if (progress !== said) {
            yield* util.say(`  ${stack} +${Math.round((yield* util.now) - start)}s: ${progress}`);
            said = progress;
          }
          // a container on an image no longer on the host waits for the deploy to replace it; only an image the render
          // wants that can't be had leaves nothing to replace it with
          const hopeless: [string, string][] = [];
          for (const r of rows.filter((x) => lags.get(x.name)?.endsWith(GONE))) {
            const image = wanted.get(r.service);
            if (!image) continue;
            if (!obtained.has(image)) obtained.set(image, yield* obtainImage(image));
            const why = obtained.get(image);
            if (why) hopeless.push([r.name, `${lags.get(r.name)}; ${why}`]);
          }
          if (hopeless.length) {
            broken = hopeless;
            break;
          }
          if (onStuck && old.length && (yield* util.now) - start >= STUCK_S) {
            yield* util.warn(
              `${stack}: ${old.join(', ')} still stand${old.length === 1 ? 's' : ''} after the deploy; replacing it`,
            );
            const go = onStuck;
            onStuck = undefined;
            yield* go(old);
            continue;
          }
          const up = new Set(ours.filter((r) => isUp(r, kind)).map((r) => r.service));
          if (services.size && [...services].every((s) => up.has(s))) {
            const leftovers = rows.filter((r) => LEFTOVER.test(r.name)).map((r) => r.name);
            if (leftovers.length) {
              yield* util.warn(
                `${stack}: containers left by an earlier, interrupted deploy: ${leftovers.join(', ')} (docker rm them)`,
              );
            }
            return;
          }
          const errors: [string, string][] = [];
          for (const r of ours.filter((x) => !up.has(x.service))) errors.push([r.name, yield* dockerError(r.name)]);
          broken = errors.filter(([, err]) => err);
          if (broken.length || (yield* util.now) >= deadline) break;
          yield* util.sleep(pause);
          pause = Math.min(pause * 2, 5);
        }
        const errors = new Map(broken);
        const states =
          rows
            .map((r) => {
              const note = errors.get(r.name) || lags.get(r.name);
              return `${r.name} ${r.state}${note ? ` (${note})` : ''}`;
            })
            .join(', ') || 'no containers';
        const why = errors.size ? 'failed to start' : `did not come up within ${Math.floor(timeoutS / 60)} min`;
        return yield* new Failed(`${stack} ${why}: ${states}${yield* coolifyStatus(cfg, stack)}`);
      });

    const deploy = (
      cfg: Cluster,
      stack: string,
      kind: StackKind,
      key: string | null,
      plan: Plan,
      force = false,
    ): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* deploying() {
        const path = composeFile(cfg, stack);
        const text = yield* Effect.sync(() => readFileSync(path, 'utf8'));
        const why = yield* whyDeploy(cfg, stack, text, force);
        if (why.kind === 'busy') yield* util.say(`  ${why.skip()}`);
        if (!why.deploys()) return false;
        const note = why.note();
        const api = cfg.deploy === 'coolify' ? coolify.api(cfg) : null;
        const folder = stackFolder(cfg, stack);
        if (!api) {
          yield* plan.change(`deploy ${stack}${note}`, [
            'docker',
            'compose',
            '-p',
            stack,
            '-f',
            path,
            'up',
            '-d',
            '--remove-orphans',
          ]);
        } else {
          yield* plan.change(
            `deploy ${stack} through Coolify${note}`,
            null,
            coolify.deploy(api, cfg, stack, kind, key, folder, text),
          );
        }
        if (!plan.dry) {
          DEPLOYED.add(stack);
          forgetLook();
          yield* markDeployed(cfg, stack, text);
          const retry = api
            ? (stuck: string[]): Effect.Effect<void, Fails> =>
                Effect.gen(function* retrying() {
                  for (const name of stuck) yield* forceRemove(name);
                  yield* coolify.deploy(api, cfg, stack, kind, key, folder, text);
                })
            : undefined;
          yield* settle(cfg, stack, kind, text, retry ? { onStuck: retry } : {});
          const agent = agentOf(cfg, stack);
          if (agent) yield* isolate(cfg, plan, [agent]); // the new container waits for this before its first downloads
        }
        return true;
      });

    const uuidOf = (cfg: Cluster, stack: string): Effect.Effect<string | null> =>
      cfg.deploy === 'coolify' ? coolify.stackUuid(stackFolder(cfg, stack)) : Effect.succeed(null);

    const stop = (cfg: Cluster, stack: string, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* stopping() {
        const uuid = yield* uuidOf(cfg, stack);
        if (uuid) {
          yield* plan.change(`stop ${stack}`, null, coolify.api(cfg).call('POST', `/services/${uuid}/stop`));
        } else {
          yield* plan.change(`stop ${stack}`, [
            'docker',
            'compose',
            '-p',
            stack,
            '-f',
            composeFile(cfg, stack),
            'stop',
          ]);
        }
      });

    const revive = (cfg: Cluster, plan: Plan, only?: ReadonlySet<string>): Effect.Effect<void, Fails> =>
      Effect.gen(function* reviving() {
        for (const stack of render.stacks(cfg).keys()) {
          if ((only && !only.has(stack)) || deployedThisRun(stack)) continue; // Coolify is starting those itself
          const up = new Set(yield* containers(cfg, stack));
          for (const cid of yield* containers(cfg, stack, undefined, true)) {
            if (up.has(cid)) continue;
            const [rc, info] = yield* util.run(
              ['docker', 'inspect', '-f', '{{.Name}} {{.HostConfig.RestartPolicy.Name}}', cid],
              { check: false },
            );
            const [name, policy] = nameAndPolicy(info);
            if (rc === 0 && (policy === 'always' || policy === 'unless-stopped')) {
              yield* plan.change(`start ${name} (it was stopped)`, ['docker', 'start', cid]);
            }
          }
        }
      });

    const start = (cfg: Cluster, stack: string, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* starting() {
        const uuid = yield* uuidOf(cfg, stack);
        if (uuid) {
          yield* plan.change(`start ${stack}`, null, coolify.api(cfg).call('POST', `/services/${uuid}/start`));
        } else {
          yield* plan.change(`start ${stack}`, [
            'docker',
            'compose',
            '-p',
            stack,
            '-f',
            composeFile(cfg, stack),
            'up',
            '-d',
          ]);
        }
      });

    const remove = (cfg: Cluster, stack: string, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* removing() {
        const folder = stackFolder(cfg, stack);
        const uuid = yield* uuidOf(cfg, stack);
        if (uuid) {
          const api = coolify.api(cfg);
          yield* plan.change(
            `delete Coolify service ${stack}`,
            null,
            api.call('DELETE', `/services/${uuid}?delete_volumes=false`),
          );
        } else if (yield* util.isFile(composeFile(cfg, stack))) {
          yield* plan.change(`remove ${stack}`, [
            'docker',
            'compose',
            '-p',
            stack,
            '-f',
            composeFile(cfg, stack),
            'down',
          ]);
        } else if ((yield* containers(cfg, stack, undefined, true)).length) {
          yield* util.warn(`${stack} has containers but no compose file; remove them with docker rm`);
        }
        if (yield* util.isDir(folder)) {
          yield* plan.change(
            `remove ${folder}`,
            null,
            Effect.sync(() => {
              for (const name of readdirSync(folder)) rmSync(join(folder, name));
              rmdirSync(folder);
            }),
          );
        }
      });

    const disconnectAndRemove = (name: string, tries = 20): Effect.Effect<void, Fails> =>
      Effect.gen(function* disconnecting() {
        let out = '';
        for (let i = 0; i < tries; i++) {
          const inspected = (yield* util.run(['docker', 'network', 'inspect', name]))[1];
          const parsed = yield* Effect.sync((): unknown => JSON.parse(inspected));
          const info = Array.isArray(parsed) && isObject(parsed[0]) ? parsed[0] : {};
          const attached = isObject(info['Containers']) ? Object.keys(info['Containers']) : [];
          for (const cid of attached)
            yield* util.run(['docker', 'network', 'disconnect', '-f', name, cid], { check: false });
          let rc: number;
          [rc, out] = yield* util.run(['docker', 'network', 'rm', name], { check: false });
          if (!rc) return;
          yield* util.sleep(3);
        }
        return yield* new Failed(`could not remove network ${name}: ${out}`);
      });

    const removeNetwork = (name: string, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* removingNetwork() {
        if ((yield* util.run(['docker', 'network', 'inspect', name], { check: false }))[0] === 0) {
          yield* plan.change(`remove network ${name}`, null, disconnectAndRemove(name));
        }
      });

    const orphans = (cfg: Cluster): Effect.Effect<string[]> =>
      Effect.gen(function* orphaning() {
        const folder = rendered(cfg, 'compose');
        const known = new Set(render.stacks(cfg).keys());
        const found = (yield* util.isDir(folder)) ? yield* Effect.sync(() => readdirSync(folder).sort()) : [];
        const out = found.filter((s) => !known.has(s));
        for (const s of out) {
          yield* util.say(
            `  ${s} is no longer in cluster.toml: \`agentctl agent remove\` cleans it up, or remove it by hand`,
          );
        }
        return out;
      });

    return {
      changedSinceDeploy,
      markDeployed,
      ensureNetworks,
      project,
      containers,
      observing,
      staleImages,
      askT3,
      agentBusy,
      whyDeploy,
      deploy,
      settle,
      forceRemove,
      imageLag,
      dockerError,
      obtainImage,
      stackContainers,
      coolifyState,
      coolifyStatus,
      serviceNetworks,
      connect,
      isolate,
      stop,
      revive,
      start,
      remove,
      removeNetwork,
      disconnectAndRemove,
      orphans,
      deployedThisRun: (stack) => Effect.sync(() => deployedThisRun(stack)),
      deployedAny: Effect.sync(() => DEPLOYED.size > 0),
      networks,
    };
  }

  static layer: Layer.Layer<StacksDeployService, never, Util | StacksCoolifyService | StacksImagesService> =
    Layer.effect(
      StacksDeployService,
      Effect.gen(function* made() {
        return StacksDeployService.of(
          StacksDeployService.make(yield* Util, yield* StacksCoolifyService, yield* StacksImagesService),
        );
      }),
    );
}
