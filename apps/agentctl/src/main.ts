// agentctl CLI: exit 0 done, 1 failed, 2 needs --yes, sudo or a manual step.
import { CHAT_APPS } from '@agentlab/core/chat-apps';
import { initWideEvents } from '@agentlab/platform/log';
import { Cause, Effect, Exit, Layer } from 'effect';
import { resolve } from 'node:path';
import { AgentsCommand } from '@/features/agents/command.ts';
import { AgentsLayer } from '@/features/agents/index.ts';
import { ApplyCommand } from '@/features/apply/command.ts';
import { ApplyLayer } from '@/features/apply/index.ts';
import { BackupsLayer, BackupsRunService, BackupsSetsService } from '@/features/backups/index.ts';
import { ChannelsCommand } from '@/features/channels/command.ts';
import { ChannelsLayer } from '@/features/channels/index.ts';
import { CodeIndexLayer } from '@/features/code-index/index.ts';
import { CompanionsCommand } from '@/features/companions/command.ts';
import { CompanionsLayer } from '@/features/companions/index.ts';
import { DepsLayer } from '@/features/deps/index.ts';
import { IosInstallService, IosLayer } from '@/features/ios/index.ts';
import { DoctorCommand } from '@/features/doctor/command.ts';
import { DoctorLayer } from '@/features/doctor/index.ts';
import { HostAgentAccountsService, HostAgentEnsureService, HostAgentLayer } from '@/features/host-agent/index.ts';
import { NetworkCommand } from '@/features/network/command.ts';
import { ApiError, NetworkLayer, NetworkSetupService } from '@/features/network/index.ts';
import { PrivilegesLayer, PrivilegesService } from '@/features/privileges/index.ts';
import { SafeguardsLayer, SafeguardsStoragegcService, SafeguardsWslhostService } from '@/features/safeguards/index.ts';
import { SecretsLayer, SecretsService } from '@/features/secrets/index.ts';
import { SetupCommand } from '@/features/setup/command.ts';
import { REACH, SetupInitService, SetupInstallService, SetupLayer, type Flags } from '@/features/setup/index.ts';
import { images, StacksImagesService, StacksLayer, type Check } from '@/features/stacks/index.ts';
import { StatusCommand } from '@/features/status/command.ts';
import { StatusLayer } from '@/features/status/index.ts';
import { StorageCommand } from '@/features/storage/command.ts';
import {
  diskimages,
  StorageConvertService,
  StorageDiskimagesService,
  StorageJobService,
  StorageLayer,
  StoragePoolmoveService,
} from '@/features/storage/index.ts';
import { UpdatesCommand } from '@/features/updates/command.ts';
import { UpdatesLayer, UpdatesReloadService } from '@/features/updates/index.ts';
import { Config, DEFAULT_PATH, type Cluster } from '@/core/config.ts';
import { Lock, type LockApi } from '@/core/lock.ts';
import * as steps from '@/core/steps.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { HelpShown, ParseError, parse, type Args, type Command } from '@/core/utils/args.ts';
import { Verified } from '@/core/verified.ts';
import {
  errorText,
  Failed,
  LOCK,
  LOCK_HOLDER_ENV,
  NEEDS,
  OK,
  OUT,
  Plan,
  Util,
  type Json,
  type UtilApi,
} from '@/core/util.ts';

export type Result = Json; // a command's --json result

// What a test puts in place of the live program: the Util everything runs through, and services over the real ones.
export interface Seams {
  util?: UtilApi;
  lock?: LockApi; // never the host's real change lock
  services?: Layer.Layer<never>; // services that replace the real ones of the same name
}

// Every feature's services and commands, the lowest first, each feature over those below it (left to provide: the core).
const appLayer = Layer.mergeAll(
  AgentsCommand.layer,
  ChannelsLayer,
  CompanionsCommand.layer,
  NetworkCommand.layer,
  SetupCommand.layer,
  StatusCommand.layer,
  StorageCommand.layer,
).pipe(
  Layer.provideMerge(DoctorLayer),
  Layer.provideMerge(UpdatesCommand.layer),
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(Layer.mergeAll(SafeguardsLayer, StatusLayer, UpdatesLayer)),
  Layer.provideMerge(Layer.mergeAll(CodeIndexLayer, CompanionsLayer, IosLayer, SetupLayer, StorageLayer)),
  Layer.provideMerge(
    Layer.mergeAll(AgentsLayer, BackupsLayer, DepsLayer, HostAgentLayer, NetworkLayer, PrivilegesLayer, SecretsLayer),
  ),
  Layer.provideMerge(StacksLayer),
);

const dryRun = { flag: '--dry-run', kind: 'flag' } as const;
const yes = (help: string) => ({ flag: '--yes', kind: 'flag', help }) as const;

export const CLI: Command = {
  help: 'agentctl CLI: exit 0 done, 1 failed, 2 needs --yes, sudo or a manual step.',
  opts: [
    { flag: '--config', kind: 'value', help: `cluster.toml (default ${DEFAULT_PATH})` },
    { flag: '--json', kind: 'flag', help: 'machine-readable output on stdout' },
  ],
  sub: {
    setup: {
      help: 'guided setup: asks a few questions, then installs and starts everything',
      opts: [
        { flag: '--reach', kind: 'value', choices: Object.keys(REACH), help: 'how people reach the agents' },
        { flag: '--no-pull', kind: 'flag', help: "don't fetch the latest agentlab first" },
        { flag: '--pulled', kind: 'flag', hidden: true }, // the re-run after a pull
        { flag: '--admin', kind: 'value', help: 'your email (the admin)' },
        {
          flag: '--domain',
          kind: 'value',
          help: 'the address of the agents (a machine name on your own network)',
        },
        { flag: '--hub-domain', kind: 'value', help: 'the address of the dashboard (cloudflare, tinyauth)' },
        { flag: '--tinyauth-domain', kind: 'value', help: 'the address of the sign-in page (tinyauth)' },
        { flag: '--people', kind: 'value', help: 'who gets agents: "sara@example.com=2, omar@example.com"' },
        { flag: '--agents', kind: 'value', help: 'just me: your agents\' names, e.g. "work, personal"' },
        { flag: '--allow-domains', kind: 'value', help: 'also let everyone at these email domains sign in' },
        {
          flag: '--netbird-address',
          kind: 'value',
          help: "netbird: this machine's NetBird address (found if it is up)",
        },
        {
          flag: '--netbird-url',
          kind: 'value',
          help: 'netbird: the management address (default https://api.netbird.io)',
        },
        {
          flag: '--netbird-users-group',
          kind: 'value',
          help: 'netbird: a NetBird group whose peers may sign in without being listed (optional)',
        },
        { flag: '--storage', kind: 'value', choices: ['shared', 'per-person'] },
        { flag: '--android', kind: 'toggle' },
        { flag: '--ios', kind: 'toggle', help: 'the iOS simulator (about 35 GB, needs an Xcode.xip)' },
        { flag: '--deploy', kind: 'value', choices: ['compose', 'coolify'] },
        {
          flag: '--network',
          kind: 'value',
          choices: ['private', 'public'],
          help: 'cloudflare: private = only devices on the Cloudflare One (WARP) client; public = a sign-in page',
        },
        {
          flag: '--https',
          kind: 'toggle',
          help: "cloudflare private: HTTPS with a Let's Encrypt certificate (default); --no-https keeps plain HTTP",
        },
        { flag: '--isolation', kind: 'value', choices: ['sysbox', 'unconfined'] },
        { flag: '--name', kind: 'value', help: 'a short name for this cluster (default: the machine name)' },
        yes('replace an existing cluster.toml with the new answers'),
        { flag: '--config-only', kind: 'flag', help: 'write cluster.toml and stop' },
      ],
    },
    secret: {
      help: 'save a secret where agentlab reads it',
      sub: {
        set: {
          help: 'save a secret from stdin (hidden prompt at a terminal)',
          pos: [
            {
              name: 'name',
              help: 'e.g. cloudflare-api, coolify, tailscale-authkey, netbird-token, companion/<name>/work-tools.md',
            },
          ],
        },
        list: { help: 'the secrets this cluster uses and whether each is saved' },
      },
    },
    init: { help: 'first command on a new server: agentctl on PATH, the agentlab group, a starter config' },
    doctor: { help: 'check the host and the config; every problem comes with its fix' },
    install: {
      help: 'one-time host setup (Docker, Sysbox, cloudflared, Coolify, KVM, units)',
      opts: [
        { flag: '--only', kind: 'many', metavar: 'STEP', help: 'run only these steps (e.g. units firewall)' },
        { flag: '--skip-images', kind: 'flag', help: 'do not build or pull images' },
      ],
    },
    apply: {
      help: 'render and deploy everything to match cluster.toml (idempotent)',
      opts: [
        { flag: '--dry-run', kind: 'flag', help: 'print the changes, make none' },
        { flag: '--stack', kind: 'value', help: 'redeploy this stack even if its file did not change' },
        { flag: '--build', kind: 'flag', help: 'rebuild (or re-pull) the images first' },
        {
          flag: '--force',
          kind: 'flag',
          help: 'redeploy every stack, even agents in the middle of a T3 turn',
        },
      ],
    },
    reload: {
      help: "restart in place the services whose code the current release changed (apply and update do it; a rollback's first move)",
      opts: [{ flag: '--dry-run', kind: 'flag', help: 'print the restarts, make none' }],
    },
    agent: {
      help: 'add, remove or list agents',
      sub: {
        add: {
          help: 'add an agent for one person',
          pos: [{ name: 'id' }, { name: 'email' }],
          opts: [
            { flag: '--memory', kind: 'value', help: 'memory cap, e.g. 12g (default: [defaults] memory)' },
            { flag: '--cpus', kind: 'value', help: 'CPU cap, e.g. 4 (default: [defaults] cpus)' },
            dryRun,
          ],
        },
        set: {
          help: "change an agent's memory or CPUs ('default' drops the override)",
          pos: [{ name: 'id' }],
          opts: [{ flag: '--memory', kind: 'value' }, { flag: '--cpus', kind: 'value' }, dryRun],
        },
        remove: {
          help: 'remove an agent (prints the plan; deleting data needs --yes)',
          pos: [{ name: 'id' }],
          opts: [
            { flag: '--keep-data', kind: 'flag', help: "keep the agent's disk image" },
            yes("confirm deleting the agent's data"),
            dryRun,
          ],
        },
        list: { help: 'every agent with its owner and limits' },
        adopt: { help: 'mark an agent that already has AI sign-ins as onboarded', pos: [{ name: 'id' }] },
      },
    },
    storage: {
      help: 'disk sizes (per-person storage), and cleaning what agentlab left in Docker',
      sub: {
        clean: {
          help: "remove agentlab's unused images and volumes and prune the build cache to its cap (apply does it too)",
          opts: [dryRun],
        },
        set: {
          help: 'set person_size (a size or "auto") and host_reserve, then apply',
          opts: [{ flag: '--person-size', kind: 'value' }, { flag: '--host-reserve', kind: 'value' }, dryRun],
        },
        convert: {
          help: 'move an ext4 disk to btrfs (the background job apply starts; no need to run it)',
          pos: [{ name: 'disk' }],
          opts: [{ flag: '--start', kind: 'flag', help: 'start it as the background job, as apply does (a retry)' }],
        },
        'into-pool': {
          help: "move a folder (host-agent, backups) into the agents' pool (the job apply starts; no need to run it)",
          pos: [{ name: 'name' }],
        },
      },
    },
    address: {
      help: "the machine's short tailnet name, which links use in place of its full name",
      sub: {
        show: { help: 'the short name, where it came from, and the hub on it' },
        set: {
          help: 'set [cluster] short_host (a name, or "auto" to find it), then apply',
          pos: [{ name: 'name' }],
          opts: [dryRun],
        },
      },
    },
    disk: {
      help: 'the disk images, and those no agent uses',
      sub: {
        list: { help: 'every disk image: its real size, last change and who uses it' },
        peek: { help: "an unused disk's top folders, through a read-only mount", pos: [{ name: 'person' }] },
        remove: {
          help: 'delete (or --archive) a disk image no agent uses',
          pos: [{ name: 'person' }],
          opts: [
            yes('confirm'),
            dryRun,
            { flag: '--archive', kind: 'maybe', metavar: 'DIR', help: 'move it into DIR (default <data>/archive)' },
          ],
        },
      },
    },
    cloudflare: {
      help: 'Cloudflare tunnel, DNS and Access',
      sub: {
        setup: {
          help: 'create or update the tunnel, DNS records and the Access application',
          opts: [
            dryRun,
            {
              flag: '--readd-idp',
              kind: 'flag',
              help: 'tunnel_idp: add back login provider hosts someone removed from a device profile',
            },
          ],
        },
      },
    },
    ios: {
      help: 'the iOS Simulator ([ios] enabled = true): its host files, then `agentctl apply` gives every agent a runtime',
      sub: {
        install: {
          help: "install simbox, x86sim and the iOS runtime (needs your own Xcode.xip or Apple ID; Apple's software is never distributed)",
          opts: [
            {
              flag: '--xip',
              kind: 'value',
              metavar: 'PATH',
              help: 'take the simulator parts from this Xcode.xip (or Xcode.app); default: sign in with an Apple ID',
            },
            {
              flag: '--runtime',
              kind: 'value',
              metavar: 'NAME',
              help: 'the runtime to fetch (default [ios] runtime, e.g. ios-27.2-24B8117-arm64)',
            },
          ],
        },
      },
    },
    backup: {
      help: 'backups of T3 chats, companion databases, queues and the config',
      sub: {
        run: { help: 'back up now (the host does this nightly)' },
        list: { help: 'backups on this server' },
        restore: {
          help: "restore one agent's T3 databases from a backup",
          pos: [{ name: 'date' }, { name: 'agent' }],
          opts: [
            yes("confirm overwriting the agent's current chats"),
            {
              flag: '--identity',
              kind: 'value',
              help: 'the age identity file (private key) that opens an encrypted backup ([backups] recipient)',
            },
          ],
        },
      },
    },
    images: {
      help: 'build or pull the agentlab images',
      sub: {
        build: {
          help: 'build images from this repo',
          pos: [
            {
              name: 'names',
              nargs: '*',
              metavar: 'NAME',
              help: `any of: ${images.IMAGE_NAMES.join(' ')} (default: all needed)`,
            },
          ],
        },
        pull: { help: 'pull images from [images] registry', pos: [{ name: 'names', nargs: '*', metavar: 'NAME' }] },
      },
    },
    companion: {
      help: 'companions an agent creates for itself (the watcher runs these)',
      sub: {
        create: {
          help: 'create a companion for an agent',
          pos: [{ name: 'agent' }, { name: 'name' }],
          opts: [{ flag: '--display-name', kind: 'value' }],
        },
        remove: {
          help: 'remove an agent-created companion (its data is archived)',
          pos: [
            { name: 'agent', help: "the companion's agent ('-': whichever agent it belongs to)" },
            { name: 'name' },
          ],
        },
      },
    },
    channel: {
      help: "a person's chat-app connections, run by their channels service, and the companions listening on them",
      sub: {
        add: {
          help: 'add a channel (then set its secrets and attach a companion)',
          pos: [{ name: 'id' }],
          opts: [
            { flag: '--app', kind: 'value', choices: CHAT_APPS, help: 'its chat app' },
            { flag: '--owner', kind: 'value', help: "the person's email, or one of their agents" },
            { flag: '--label', kind: 'value', help: 'its name on the hub (default: the app)' },
          ],
        },
        remove: {
          help: 'remove a channel (a WhatsApp one logs out; secrets and session are archived)',
          pos: [{ name: 'id' }],
        },
        list: { help: 'the channels and who listens on each' },
        attach: {
          help: 'a companion listens on a channel',
          pos: [{ name: 'id' }, { name: 'companion' }],
          opts: [
            { flag: '--name', kind: 'value', help: "the name it answers to there (default: the companion's)" },
            { flag: '--default', kind: 'flag', help: 'it answers what addresses the channel itself' },
            { flag: '--trigger', kind: 'append', help: 'a word that calls it, such as /leafy (repeatable)' },
            { flag: '--access', kind: 'append', help: 'a person who may give it work there (repeatable)' },
          ],
        },
        detach: { help: 'a companion stops listening on a channel', pos: [{ name: 'id' }, { name: 'companion' }] },
        move: {
          help: "a bot channel's companion is swapped for another of the person's",
          pos: [{ name: 'id' }, { name: 'companion' }],
        },
        rename: {
          help: "a channel's name on the hub, such as 'Family WhatsApp' (40 characters at most)",
          pos: [{ name: 'id' }, { name: 'label' }],
        },
        pause: { help: 'pause a channel (its service stops listening there)', pos: [{ name: 'id' }] },
        resume: { help: 'resume a paused channel', pos: [{ name: 'id' }] },
        restart: { help: 'reconnect a channel (after its secrets changed)', pos: [{ name: 'id' }] },
      },
    },
    update: {
      help: 'pull agentlab, rebuild the images, apply; busy agents are waited for',
      opts: [
        { flag: '--scheduled', kind: 'flag', help: "run by the host's update schedule (recorded as such)" },
        { flag: '--pulled', kind: 'flag', hidden: true }, // the re-run after a pull
        {
          flag: '--resume',
          kind: 'flag',
          help: "don't wait for busy agents: restart them now and resume their chats",
        },
        { flag: '--force', kind: 'flag', help: 'deploy even while heavy work (checks, builds, low memory) runs' },
        {
          flag: '--verbose',
          kind: 'flag',
          help: 'print every step in detail, not one line per step (or set AGENTLAB_VERBOSE=1)',
        },
        {
          ...dryRun,
          help: 'print the accepted dependency upgrades the next release would take, whether heavy work would hold it, change nothing',
        },
      ],
    },
    'host-agent': {
      help: 'the host agent ([host_agent]): T3 as root on the host, for admins',
      sub: {
        pair: {
          help: 'a one-time T3 pairing link',
          opts: [{ flag: '--label', kind: 'value', help: "the device's name in T3's list" }],
        },
        setup: {
          help: 'its part of apply alone: folders, tools, T3 defaults and projects, git, context, unit',
          opts: [
            { ...dryRun, help: 'print every change, with a diff of each file, and write nothing' },
            {
              flag: '--root',
              kind: 'value',
              help: 'write a fresh setup under this folder instead (its home and unit), starting nothing',
            },
          ],
        },
      },
    },
    wsl: {
      help: "on WSL: agentlab's Windows boot task and freeze watchdog ([cluster] wsl_autostart, [wsl])",
      sub: {
        setup: {
          help: 'its part of apply alone: write the scripts, register the tasks, retire the hand-made ones',
          opts: [{ ...dryRun, help: 'print every change, with a diff of each script, and change nothing' }],
        },
        remove: { help: "unregister agentlab's Windows tasks and delete their scripts", opts: [dryRun] },
      },
    },
    status: { help: 'agents, health, memory and disk at a glance' },
    config: {
      help: 'print the resolved config, or `config edit` to change it',
      pos: [{ name: 'action', nargs: '?', choices: ['show', 'edit'], default: 'show' }],
    },
  },
};

export const CHANGES = new Set([
  'apply',
  'reload',
  'agent',
  'storage',
  'address',
  'disk',
  'companion',
  'channel',
  'update',
  'install',
  'ios',
  'backup',
  'cloudflare',
  'host-agent',
  'wsl',
]);
export const LOCK_WAIT_S = 8 * 3600; // longer than any healthy change (an update waits up to wait_hours for idle agents)

// Changes wait for each other (the hub, the nightly update and a person can all start one); reads never wait. A change
// that waits past waitS fails, naming the holder, instead of queueing behind a stuck one forever.
export const oneAtATime = (
  args: Args,
  argv: string[],
  waitS: number = LOCK_WAIT_S,
  path: string = LOCK,
): Effect.Effect<number | undefined, Failed, Util | Lock> =>
  Effect.gen(function* waiting() {
    if (
      !CHANGES.has(args.cmd) ||
      args.flag('dry_run') ||
      ['list', 'adopt', 'convert', 'pair', 'show'].includes(args.action)
    ) {
      return undefined;
    }
    const util = yield* Util;
    const lock = yield* Lock;
    const fd = yield* lock.openLock(path);
    if (fd === undefined) return undefined; // not root: the command itself will ask for sudo
    const deadline = (yield* util.monotonic) + waitS;
    let said = false;
    while (!(yield* lock.tryExclusive(fd))) {
      const holderPid = yield* util.lockPid(path);
      if (holderPid === process.ppid || String(holderPid) === process.env[LOCK_HOLDER_ENV]) {
        // the change that started this run holds the lock, waiting for it (a re-run on pulled code, a rollback's apply)
        yield* lock.close(fd);
        return undefined;
      }
      const holder = yield* util.lockHolder(path);
      if ((yield* util.monotonic) >= deadline) {
        yield* lock.close(fd);
        return yield* new Failed(
          `gave up after ${String(Number((waitS / 3600).toPrecision(6)))} h waiting for another agentctl change` +
            (holder ? `: ${holder}` : '') +
            '. If it is stuck, stop that process and run this again.',
        );
      }
      if (!said) {
        yield* util.say(`waiting for another agentctl change to finish${holder ? ` (${holder})` : ''}…`);
        said = true;
      }
      yield* util.sleep(5);
    }
    yield* lock.record(fd, `${process.pid} ${argv.join(' ')}\n`);
    yield* lock.hold(fd);
    return fd;
  });

export class DoctorFailed extends Failed {
  constructor(checks: Check[]) {
    super(`${checks.filter((ch) => ch.severity === 'error').length} checks failed`);
    this.result = { checks };
  }
}

// Fast-forward the checkout and re-run on the new code; a failed pull is only a note.
export const freshCodeThenRerun = (argv: string[]) =>
  Effect.gen(function* pulling() {
    const util = yield* Util;
    const update = yield* UpdatesCommand;
    const pulled = yield* update
      .pull('main')
      .pipe(
        Effect.catch((error) =>
          error instanceof Failed
            ? Effect.as(util.warn(`not fetching the latest agentlab: ${error.message}`), undefined)
            : Effect.die(error),
        ),
      );
    if (!pulled) return;
    const [before, after] = pulled;
    if (before !== after) {
      yield* util.say(`agentlab ${before} -> ${after}; continuing with the new code`);
      yield* update.rerun(argv);
    }
  });

export const runDoctor = (cfg: Cluster) =>
  Effect.gen(function* checking() {
    const checks = yield* (yield* DoctorCommand).runAll(cfg);
    if (!OUT.json) {
      const marks = { ok: 'ok  ', info: 'note', warning: 'warn', error: 'FAIL' } as const;
      for (const ch of checks) {
        const fix = ch.fix ? `\n       fix: ${ch.fix}` : '';
        process.stdout.write(`${marks[ch.severity]} ${ch.message}${fix}\n`);
      }
    }
    if (checks.some((ch) => ch.severity === 'error')) return yield* new DoctorFailed(checks);
    return { checks };
  });

const need = (args: Args, name: string): Effect.Effect<string, Failed> => {
  const v = args.value(name);
  return v === null ? Effect.fail(new Failed(`missing ${name}`)) : Effect.succeed(v);
};

const setupFlags = (args: Args): Flags => ({
  reach: args.value('reach'),
  admin: args.value('admin'),
  domain: args.value('domain'),
  hub_domain: args.value('hub_domain'),
  tinyauth_domain: args.value('tinyauth_domain'),
  people: args.value('people'),
  agents: args.value('agents'),
  allow_domains: args.value('allow_domains'),
  netbird_address: args.value('netbird_address'),
  netbird_url: args.value('netbird_url'),
  netbird_users_group: args.value('netbird_users_group'),
  storage: args.value('storage'),
  android: args.toggle('android'),
  ios: args.toggle('ios'),
  deploy: args.value('deploy'),
  isolation: args.value('isolation'),
  name: args.value('name'),
  network: args.value('network'),
  https: args.toggle('https'),
  yes: args.flag('yes'),
  config_only: args.flag('config_only'),
});

// A refused Cloudflare call is a failure to show, like any other command's.
const shown = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) => (error instanceof ApiError ? new Failed(error.message) : error));

export const dispatch = (args: Args, argv: string[]) =>
  Effect.gen(function* dispatching() {
    const { cmd, action } = args;
    const path = args.config;
    const dry = args.flag('dry_run');
    const util = yield* Util;
    const config = yield* Config;
    const plan = new Plan(dry, util);
    const result = (value: object): Result => ({ ...value });
    if (cmd === 'agent' && action === 'add') {
      const agents = yield* AgentsCommand;
      const added = yield* agents.add(
        path,
        yield* need(args, 'id'),
        yield* need(args, 'email'),
        dry,
        args.value('memory'),
        args.value('cpus'),
      );
      return result(added);
    }
    if (cmd === 'agent' && action === 'set') {
      const agents = yield* AgentsCommand;
      const set = yield* agents.setLimits(path, yield* need(args, 'id'), args.value('memory'), args.value('cpus'), dry);
      return result(set);
    }
    if (cmd === 'storage' && action === 'convert' && args.flag('start')) {
      const disk = yield* need(args, 'disk');
      const launched = yield* (yield* StorageConvertService).retry(yield* config.load(path), disk, path);
      if (!launched.started) return yield* new Failed(`the ${disk} disk conversion did not start: ${launched.why}`);
      return result(launched);
    }
    if (cmd === 'storage' && action === 'convert') {
      yield* (yield* StorageJobService).job(yield* config.load(path), yield* need(args, 'disk'));
      return undefined;
    }
    if (cmd === 'storage' && action === 'into-pool') {
      yield* (yield* StoragePoolmoveService).job(yield* config.load(path), yield* need(args, 'name'));
      return undefined;
    }
    if (cmd === 'storage' && action === 'clean') {
      const cleaned = yield* (yield* SafeguardsStoragegcService).clean(yield* config.load(path), plan);
      return result(cleaned);
    }
    if (cmd === 'storage') {
      const sizes = yield* (yield* StorageCommand).setSizes(
        path,
        args.value('person_size'),
        args.value('host_reserve'),
        dry,
      );
      return result(sizes);
    }
    if (cmd === 'address' && action === 'set') {
      return result(yield* (yield* NetworkCommand).set(path, yield* need(args, 'name'), dry));
    }
    if (cmd === 'agent' && action === 'remove') {
      const removed = yield* (yield* AgentsCommand).remove(
        path,
        yield* need(args, 'id'),
        args.flag('keep_data'),
        args.flag('yes'),
        dry,
      );
      return result(removed);
    }
    if (cmd === 'companion' && action === 'create') {
      const companions = yield* CompanionsCommand;
      const created = yield* companions.create(
        path,
        yield* need(args, 'agent'),
        yield* need(args, 'name'),
        args.value('display_name') ?? '',
      );
      return result(created);
    }
    if (cmd === 'channel') {
      const channels = yield* ChannelsCommand;
      if (action === 'add') {
        const added = yield* channels.add(
          path,
          yield* need(args, 'id'),
          yield* need(args, 'app'),
          yield* need(args, 'owner'),
          args.value('label') ?? '',
        );
        return result(added);
      }
      if (action === 'remove') return result(yield* channels.remove(path, yield* need(args, 'id')));
      if (action === 'list') return result(yield* channels.list(path));
      if (action === 'attach') {
        const attached = yield* channels.attach(path, yield* need(args, 'id'), yield* need(args, 'companion'), {
          name: args.value('name') ?? '',
          default: args.flag('default'),
          triggers: args.list('trigger'),
          access: args.list('access'),
        });
        return result(attached);
      }
      if (action === 'detach') {
        return result(yield* channels.detach(path, yield* need(args, 'id'), yield* need(args, 'companion')));
      }
      if (action === 'move') {
        return result(yield* channels.move(path, yield* need(args, 'id'), yield* need(args, 'companion')));
      }
      if (action === 'rename') {
        return result(yield* channels.rename(path, yield* need(args, 'id'), yield* need(args, 'label')));
      }
      if (action === 'pause' || action === 'resume' || action === 'restart') {
        const event = action === 'pause' ? 'PAUSE' : action === 'resume' ? 'RESUME' : 'RESTART';
        return result(yield* channels.control(path, yield* need(args, 'id'), event));
      }
    }
    if (cmd === 'companion') {
      const companions = yield* CompanionsCommand;
      const name = yield* need(args, 'name');
      const agent = yield* need(args, 'agent');
      // the hub's remove: the companion's own agent
      const owner = agent === '-' ? yield* companions.ownerOf(yield* config.load(path), name) : agent;
      return result(yield* companions.remove(path, owner, name));
    }
    if (cmd === 'init') return result(yield* (yield* SetupInitService).init(path));
    if (cmd === 'setup') {
      if (!(args.flag('pulled') || args.flag('no_pull'))) yield* freshCodeThenRerun(argv);
      return result(yield* (yield* SetupCommand).setup(path, setupFlags(args)));
    }
    if (cmd === 'config' && action === 'edit') return result(yield* (yield* SetupInitService).edit(path));
    const updates = yield* UpdatesCommand;
    if (cmd === 'update' && dry) return result(yield* updates.preview(yield* config.load(path)));
    if (cmd === 'update' && !args.flag('pulled')) {
      // a config may use options only newer code knows: get that code first
      const loaded = yield* Effect.exit(config.load(path));
      if (Exit.isFailure(loaded)) {
        const error = Cause.squash(loaded.cause);
        if (!(error instanceof Failed)) return yield* Effect.die(error);
        yield* freshCodeThenRerun(argv);
      }
    }
    const cfg = yield* config.load(path);
    if (cmd === 'doctor') return result(yield* runDoctor(cfg));
    if (cmd === 'disk' && action === 'list') return result(yield* (yield* StorageDiskimagesService).show(cfg));
    if (cmd === 'disk' && action === 'peek') {
      return result(yield* (yield* StorageDiskimagesService).peek(cfg, yield* need(args, 'person')));
    }
    if (cmd === 'disk') {
      const given = args.value('archive');
      const archive = given === null ? null : given || `${cfg.data}/${diskimages.ARCHIVE}`;
      const removed = yield* (yield* StorageDiskimagesService).remove(
        cfg,
        yield* need(args, 'person'),
        args.flag('yes'),
        dry,
        archive,
      );
      return result(removed);
    }
    if (cmd === 'ios') {
      const done = yield* (yield* IosInstallService).install(cfg, {
        xip: args.value('xip'),
        runtime: args.value('runtime'),
      });
      return result(done);
    }
    if (cmd === 'install') {
      const only = args.list('only');
      const installed = yield* (yield* SetupInstallService).install(
        cfg,
        path,
        only.length ? only : null,
        args.flag('skip_images'),
      );
      return result(installed);
    }
    if (cmd === 'apply') {
      const applied = yield* (yield* ApplyCommand).apply(
        cfg,
        path,
        dry,
        args.value('stack'),
        args.flag('build'),
        null,
        args.flag('force'),
      );
      return result(applied);
    }
    if (cmd === 'reload') return result(yield* (yield* UpdatesReloadService).reload(cfg, plan));
    if (cmd === 'secret' && action === 'set') {
      return result(yield* (yield* SecretsService).setSecret(cfg, yield* need(args, 'name')));
    }
    if (cmd === 'secret') {
      const rows = yield* (yield* SecretsService).listing(cfg);
      if (!OUT.json) {
        for (const r of rows) process.stdout.write(`${r.set ? 'set    ' : 'missing'} ${r.name}: ${r.about}\n`);
      }
      return { secrets: rows };
    }
    if (cmd === 'agent' && action === 'adopt') {
      return result(yield* (yield* AgentsCommand).adopt(cfg, yield* need(args, 'id')));
    }
    if (cmd === 'agent') return { agents: yield* (yield* AgentsCommand).listing(cfg) };
    if (cmd === 'cloudflare') {
      yield* shown((yield* NetworkSetupService).setup(cfg, plan, path, undefined, args.flag('readd_idp')));
      return {};
    }
    if (cmd === 'backup') {
      if (action === 'run') return result(yield* (yield* BackupsRunService).runBackup(cfg, path));
      if (action === 'list') return { backups: yield* (yield* BackupsSetsService).listing(cfg) };
      const identity = args.value('identity');
      const restored = yield* (yield* BackupsRunService).restore(
        cfg,
        yield* need(args, 'date'),
        yield* need(args, 'agent'),
        args.flag('yes'),
        identity === null ? undefined : resolve(identity),
      );
      return result(restored);
    }
    if (cmd === 'images') {
      const names = args.list('names');
      const known: readonly string[] = images.IMAGE_NAMES;
      const unknown = [...new Set(names.filter((n) => !known.includes(n)))].sort();
      if (unknown.length) {
        return yield* new Failed(`unknown image ${unknown.join(', ')}: choose from ${images.IMAGE_NAMES.join(', ')}`);
      }
      const chosen = names.length ? (names as images.ImageName[]) : undefined;
      const built = new Plan(false, util);
      const stacks = yield* StacksImagesService;
      if (action === 'build') {
        const gc = yield* SafeguardsStoragegcService;
        yield* gc.guard(cfg, built, 'The image build', yield* gc.growth(cfg, chosen ?? images.needed(cfg)));
        yield* stacks.build(cfg, built, chosen, true);
        yield* gc.clean(cfg, built);
      } else yield* stacks.pull(cfg, built, chosen);
      return {};
    }
    if (cmd === 'update') {
      return result(
        yield* updates.runUpdate(cfg, path, {
          scheduled: args.flag('scheduled'),
          pulled: args.flag('pulled'),
          argv: argv.filter((a) => a !== '--pulled'),
          resumeNow: args.flag('resume'),
          force: args.flag('force'),
          verbose: steps.verbose(args.flag('verbose')),
        }),
      );
    }
    if (cmd === 'status') return result(yield* (yield* StatusCommand).show(cfg));
    if (cmd === 'address') return result(yield* (yield* NetworkCommand).show(cfg));
    if (cmd === 'host-agent' && action === 'setup') {
      return result(yield* (yield* HostAgentEnsureService).setup(cfg, { dry, root: args.value('root') ?? '' }));
    }
    if (cmd === 'host-agent') {
      return result(yield* (yield* HostAgentAccountsService).pair(cfg, args.value('label') ?? 'host agent'));
    }
    if (cmd === 'wsl') {
      const wsl = yield* SafeguardsWslhostService;
      if (!(yield* wsl.isWsl)) return yield* new Failed('not a WSL host');
      if (action === 'remove') yield* wsl.remove(plan, 'agentctl wsl remove');
      else yield* wsl.ensure(cfg, plan);
      return {};
    }
    if (cmd === 'config') {
      if (!OUT.json) process.stdout.write(`${JSON.stringify(cfg, null, 2)}\n`);
      return { config: cfg };
    }
    return {};
  });

// Move global options to the front, so `--json` works anywhere on the command line.
export function globalFirst(argv: string[]): string[] {
  const front: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--json' || a.startsWith('--config=')) front.push(a);
    else if (a === '--config' && i + 1 < argv.length) front.push(a, argv[++i] ?? '');
    else rest.push(a);
  }
  return [...front, ...rest];
}

export function parseArgs(argv: string[]): Args {
  const args = parse(CLI, argv);
  args.config = args.value('config') ?? DEFAULT_PATH;
  args.json = args.flag('json');
  if (args.cmd === 'config') args.action = args.value('action') ?? 'show';
  return args;
}

export interface Report {
  ok: boolean;
  exit: number;
  error: string;
  result: Result;
  changes: typeof OUT.changes;
  messages: string[];
  warnings: string[];
}

// The services of every command over the one Util (a test's own, or the machine's), and what a test put over them.
export const programLayer = (seams: Seams = {}) => {
  const core = Layer.mergeAll(
    Steps.layer,
    Verified.layer,
    Treehash.layer,
    Config.layer,
    Layer.succeed(Lock, seams.lock ?? Lock.make()),
  ).pipe(Layer.provideMerge(Layer.succeed(Util, seams.util ?? Util.make())));
  const live = appLayer.pipe(Layer.provideMerge(core));
  return seams.services ? Layer.merge(live, seams.services) : live;
};

export async function main(given: string[] = process.argv.slice(2), seams: Seams = {}): Promise<number> {
  const argv = globalFirst(given);
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof HelpShown) {
      process.stdout.write(error.text);
      return OK;
    }
    if (error instanceof ParseError) {
      process.stderr.write(`${error.usage}\n${error.prog}: error: ${error.message}\n`);
      return NEEDS; // argparse's exit code for a bad command line
    }
    throw error;
  }
  OUT.json = args.json;
  // a failure to show is the command's exit code; anything else is a crash, thrown as it was
  const program = Effect.gen(function* running() {
    yield* (yield* PrivilegesService).elevate(args, argv);
    yield* oneAtATime(args, argv);
    return (yield* dispatch(args, argv)) ?? {};
  }).pipe(
    Effect.map((result) => ({ result, failed: undefined, shown: false })),
    Effect.catch((error) =>
      error instanceof Failed
        ? Effect.gen(function* failing() {
            const update = yield* UpdatesCommand;
            return { result: error.result, failed: error, shown: update.shown.has(error) };
          })
        : Effect.die(error),
    ),
  );
  const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(programLayer(seams))));
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  const { result, failed, shown: shownAlready } = exit.value;
  const code = failed?.code ?? OK;
  const error = failed?.message ?? '';
  if (OUT.json) {
    const report: Report = {
      ok: code === OK,
      exit: code,
      error,
      result,
      changes: OUT.changes,
      messages: OUT.messages,
      warnings: OUT.warnings,
    };
    process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
  } else if (error && !shownAlready) {
    process.stderr.write(`${code === NEEDS ? 'needs action: ' : 'error: '}${error}\n`);
  }
  return code;
}

if (import.meta.main) {
  initWideEvents('agentctl', { quietInTerminal: true });
  let interrupted = false;
  process.on('SIGINT', () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    steps.interrupted();
    if (OUT.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, exit: 1, error: 'interrupted', result: {}, changes: OUT.changes, messages: OUT.messages, warnings: OUT.warnings }, null, 1)}\n`,
      );
    } else process.stderr.write('error: interrupted\n');
    process.exit(1);
  });
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`error: ${errorText(e)}\n${e instanceof Error ? (e.stack ?? '') : ''}\n`);
      process.exit(1);
    },
  );
}
