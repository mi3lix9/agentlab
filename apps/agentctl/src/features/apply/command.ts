// `agentctl apply`: idempotent; every step reads current state and changes only what differs.
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { Config, type AgentCfg, type Cluster, type ConfigApi } from '@/core/config.ts';
import { Steps, type StepsApi } from '@/core/steps.ts';
import { Plan, Util, type UtilApi } from '@/core/util.ts';
import { CompanionsTemplateService, type CompanionsTemplate, type Result } from '@/features/companions/index.ts';
import {
  NetworkHostsService,
  NetworkSetupService,
  type NetworkHosts,
  type NetworkSetup,
} from '@/features/network/index.ts';
import {
  SafeguardsEarlyoomService,
  SafeguardsStoragegcService,
  SafeguardsUnitsService,
  SafeguardsWslhostService,
  type SafeguardsEarlyoom,
  type SafeguardsStoragegc,
  type SafeguardsUnits,
  type SafeguardsWslhost,
} from '@/features/safeguards/index.ts';
import { SetupInstallService, type SetupInstall } from '@/features/setup/index.ts';
import {
  StacksBuilderService,
  StacksChannelsService,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksQueueFoldersService,
  StacksRenderService,
  deploy as deployed,
  images,
  render,
  type StacksBuilder,
  type StacksChannels,
  type StacksDeploy,
  type StacksHealth,
  type StacksImages,
  type StacksQueueFolders,
  type StacksRender,
} from '@/features/stacks/index.ts';
import {
  StorageConvertService,
  StorageEnsureService,
  StoragePoolfoldersService,
  type convert,
  type StorageConvert,
  type StorageEnsure,
  type StoragePoolfolders,
} from '@/features/storage/index.ts';
import { HostAgentEnsureService, type HostAgentEnsure } from '@/features/host-agent/index.ts';
import {
  UpdatesReloadService,
  UpdatesRolloutService,
  type UpdatesReload,
  type UpdatesRollout,
} from '@/features/updates/index.ts';
import { ApplyFilesService, type ApplyFiles } from './files.service.ts';
import { ApplyHostService, type ApplyHost } from './host.service.ts';
import { ApplyKeysService, type ApplyKeys } from './keys.service.ts';
import { SLOW_S, slowest, type Applied, type ApplyFailure } from './utils/applied.ts';
import { failing } from './utils/steps.ts';

// What apply does, whole and step by step.
export interface Apply {
  // the whole apply of the cluster: every step in its order, then what it reported
  readonly apply: (
    cfg: Cluster,
    configPath: string,
    dry?: boolean,
    stack?: string | null,
    build?: boolean,
    only?: ReadonlySet<string> | null,
    force?: boolean,
    // false: the caller restarts the services onto the current release, then the companions' (update's steps)
    inPlace?: boolean,
  ) => Effect.Effect<Applied, ApplyFailure>;
  readonly folders: ApplyFiles['folders'];
  readonly owned: ApplyFiles['owned'];
  readonly mountPoint: ApplyFiles['mountPoint'];
  readonly volumeFolders: ApplyFiles['volumeFolders'];
  readonly agentFiles: ApplyFiles['agentFiles'];
  readonly docketFiles: ApplyFiles['docketFiles'];
  readonly coreFiles: ApplyFiles['coreFiles'];
  readonly tunnelTokenCopy: ApplyFiles['tunnelTokenCopy'];
  readonly upstreamRef: ApplyFiles['upstreamRef'];
  readonly seedCompanion: ApplyFiles['seedCompanion'];
  readonly companionFiles: ApplyFiles['companionFiles'];
  readonly companionLists: ApplyFiles['companionLists'];
  readonly signedIn: ApplyFiles['signedIn'];
  readonly adopt: ApplyFiles['adopt'];
  readonly gateReadable: ApplyKeys['gateReadable'];
  readonly accountsKeys: ApplyKeys['accountsKeys'];
  readonly approvalKeys: ApplyKeys['approvalKeys'];
  readonly staleBridgeKeys: ApplyKeys['staleBridgeKeys'];
  readonly bridgedSeeds: ApplyKeys['bridgedSeeds'];
  readonly firewall: ApplyHost['firewall'];
  readonly codeChangedAt: ApplyHost['codeChangedAt'];
  readonly startedAt: ApplyHost['startedAt'];
  readonly releaseSwitchedAt: ApplyHost['releaseSwitchedAt'];
  readonly hostServices: ApplyHost['hostServices'];
  readonly finishHttps: ApplyHost['finishHttps'];
}

export class ApplyCommand extends Context.Service<ApplyCommand, Apply>()('agentlab/apply/ApplyCommand') {
  static make(
    util: UtilApi,
    config: ConfigApi,
    steps: StepsApi,
    files: ApplyFiles,
    keys: ApplyKeys,
    host: ApplyHost,
    builder: StacksBuilder,
    channels: StacksChannels,
    deploy: StacksDeploy,
    health: StacksHealth,
    imageSvc: StacksImages,
    queueFolders: StacksQueueFolders,
    renderSvc: StacksRender,
    reload: UpdatesReload,
    rollout: UpdatesRollout,
    install: SetupInstall,
    earlyoom: SafeguardsEarlyoom,
    safeguards: SafeguardsUnits,
    wslhost: SafeguardsWslhost,
    storagegc: SafeguardsStoragegc,
    hostsfile: NetworkHosts,
    network: NetworkSetup,
    template: CompanionsTemplate,
    conversion: StorageConvert,
    diskEnsure: StorageEnsure,
    poolfolders: StoragePoolfolders,
    hostagent: HostAgentEnsure,
  ): Apply {
    const apply = (
      cfg: Cluster,
      configPath: string,
      dry = false,
      stack: string | null = null,
      build = false,
      only: ReadonlySet<string> | null = null,
      force = false,
      inPlace = true,
    ): Effect.Effect<Applied, ApplyFailure> =>
      Effect.gen(function* applying() {
        const plan = new Plan(dry, util);
        // a host with no release (a checkout run in development) has nothing to restart in place
        const reloads = only === null && inPlace && (yield* reload.currentRelease()) !== null;
        const slow: [string, number][] = [];
        const timed = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
          Effect.flatMap(util.monotonic, (began) =>
            effect.pipe(
              Effect.ensuring(
                Effect.flatMap(util.monotonic, (ended) =>
                  Effect.sync(() => {
                    if (ended - began >= SLOW_S) slow.push([phase, ended - began]);
                  }),
                ),
              ),
            ),
          );
        if (!dry) yield* util.needRoot('agentctl apply');
        yield* util.say(`${dry ? 'Dry run: ' : ''}${cfg.name}: ${cfg.agents.length} agents, deploy via ${cfg.deploy}`);
        const access = cfg.auth.cloudflare;
        if (cfg.auth.mode === 'cloudflare-access' && !(access.team && access.audience)) {
          yield* util.warn(
            'Cloudflare Access is not set up yet, so the gate lets nobody in: run agentctl cloudflare setup',
          );
        }
        const first = !(yield* util.exists(join(cfg.data, 'rendered', 'cluster.json')));
        const existing: AgentCfg[] = [];
        if (first) for (const a of cfg.agents) if (yield* util.isDir(`${a.path}/home`)) existing.push(a);
        // before the disks: a conversion needs btrfs-progs
        yield* timed('base packages', install.basePackages(plan));
        yield* timed(
          'earlyoom',
          earlyoom.ensure(plan, (packages) => install.aptInstall(packages)),
        );
        yield* timed(
          'safeguards',
          Effect.flatMap(wslhost.isWsl, (wsl) => safeguards.ensure(cfg, plan, wsl)),
        );
        yield* timed('folders', files.folders(cfg, plan));
        if (!dry && cfg.seed.length) yield* config.persistSeeds(cfg);
        const conversions: convert.Launch[] = [];
        // in the background: it stops nothing until its agents are idle
        for (const u of yield* timed('disks', diskEnsure.ensure(cfg, plan))) {
          const launched = yield* failing(conversion.start(cfg, u, plan, configPath));
          if (launched) conversions.push(launched);
        }
        for (const a of cfg.agents) yield* timed('agent files', files.agentFiles(cfg, a, plan));
        yield* timed('core files', files.coreFiles(cfg, plan));
        yield* timed('queue folders', queueFolders.queueFolders(cfg, plan));
        yield* timed('docket files', files.docketFiles(cfg, plan));
        yield* timed('accounts keys', keys.accountsKeys(cfg, plan));
        for (const comp of cfg.companions) yield* timed('companion files', files.companionFiles(cfg, comp, plan));
        yield* timed('stale bridge keys', keys.staleBridgeKeys(cfg, plan));
        // before the agents' stacks deploy: their Accounts app reads it on start
        yield* timed('bridged seeds', keys.bridgedSeeds(cfg, plan));
        yield* timed('channels files', channels.files(cfg, plan));
        // after its channels keys folder
        yield* timed('approval keys', keys.approvalKeys(cfg, plan));
        yield* timed('networks', deploy.ensureNetworks(cfg, plan));
        const rendered = yield* renderSvc.allFiles(cfg);
        const changed = yield* timed('rendered files', renderSvc.writeRendered(cfg, plan));
        yield* timed('firewall', host.firewall(changed, plan));
        // before the units: agentlab-disks reads it
        yield* timed('pool mounts', poolfolders.writeMounts(cfg, plan));
        yield* timed('units', install.units(cfg, configPath, plan));
        // a reload (this apply's own, or update's) restarts the host units by their code key; otherwise by file times
        if (inPlace && !reloads) yield* timed('host services', host.hostServices(plan));
        const intoPool = yield* timed('pool folders', poolfolders.ensure(cfg, plan, configPath));
        yield* timed('builder', builder.ensure(cfg, plan));
        yield* timed('host agent', hostagent.settle(cfg, plan, intoPool.has('host-agent')));
        yield* timed('hosts file', hostsfile.ensure([], plan));
        yield* timed('wsl host', wslhost.ensure(cfg, plan));
        let building: images.ImageName[] = [];
        if (images.local(cfg)) {
          building = build ? images.needed(cfg) : yield* imageSvc.absent(cfg);
          const wanted = building;
          if (wanted.length) yield* storagegc.guard(cfg, plan, 'The image build', yield* storagegc.growth(cfg, wanted));
        }
        yield* timed('images', imageSvc.ensure(cfg, plan, build));
        const stacks = [...render.stacks(cfg)].filter(([name]) => !only || only.has(name));
        // one look at the host answers every stack's question: is it running, and on its images' newest builds
        yield* timed(
          'stacks',
          deploy.observing(
            Effect.gen(function* deploying() {
              for (const [i, [name, [kind, key]]] of stacks.entries()) {
                yield* steps.progress({ done: i, total: stacks.length, item: name.replace(/^agentlab-/, '') });
                if (dry) {
                  const why = yield* deploy.whyDeploy(
                    cfg,
                    name,
                    rendered.get(`compose/${name}/docker-compose.yml`) ?? '',
                    force || name === stack,
                  );
                  if (why.kind === 'busy') yield* util.say(`  ${why.skip()}`);
                  if (why.deploys()) yield* plan.change(`deploy ${name}${why.note()}`);
                  continue;
                }
                yield* rollout.deployStack(cfg, name, kind, key, plan, force || name === stack);
              }
            }),
          ),
        );
        yield* timed('companion lists', files.companionLists(cfg, plan));
        for (const a of existing) yield* files.adopt(a, plan);
        yield* timed('revive', deploy.revive(cfg, plan, only ?? undefined));
        yield* timed('connect', deploy.connect(cfg, plan));
        yield* timed('isolate', deploy.isolate(cfg, plan));
        if (reloads) yield* timed('reload', reload.reload(cfg, plan));
        let templates: Record<string, Result> = {};
        if (only === null) {
          yield* timed('cloudflare people', failing(network.syncPeople(cfg, plan)));
          yield* timed('https', host.finishHttps(cfg, plan));
          yield* deploy.orphans(cfg);
          if (inPlace) templates = yield* timed('companion templates', template.updateAll(cfg, plan));
        }
        // what the builds and deploys left: old images, unused volumes, cache past its cap (a run that built and
        // deployed nothing left none, and Docker takes seconds to account for them)
        if (dry || building.length || deployed.DEPLOYED.size) yield* timed('storage clean', storagegc.clean(cfg, plan));
        if (!dry && !changed.length) yield* util.say('  rendered files unchanged');
        if (!dry && only === null) yield* timed('wait ready', health.waitReady(cfg));
        const slowList = slowest(slow);
        if (slowList.length) yield* util.say(`  apply spent its time in: ${slowList.join(', ')}`);
        return { changed_files: changed, companion_templates: templates, conversions, slow: slowList };
      });

    return {
      apply,
      folders: files.folders,
      owned: files.owned,
      mountPoint: files.mountPoint,
      volumeFolders: files.volumeFolders,
      agentFiles: files.agentFiles,
      docketFiles: files.docketFiles,
      coreFiles: files.coreFiles,
      tunnelTokenCopy: files.tunnelTokenCopy,
      upstreamRef: files.upstreamRef,
      seedCompanion: files.seedCompanion,
      companionFiles: files.companionFiles,
      companionLists: files.companionLists,
      signedIn: files.signedIn,
      adopt: files.adopt,
      gateReadable: keys.gateReadable,
      accountsKeys: keys.accountsKeys,
      approvalKeys: keys.approvalKeys,
      staleBridgeKeys: keys.staleBridgeKeys,
      bridgedSeeds: keys.bridgedSeeds,
      firewall: host.firewall,
      codeChangedAt: host.codeChangedAt,
      startedAt: host.startedAt,
      releaseSwitchedAt: host.releaseSwitchedAt,
      hostServices: host.hostServices,
      finishHttps: host.finishHttps,
    };
  }

  static layer = Layer.effect(
    ApplyCommand,
    Effect.gen(function* made() {
      return ApplyCommand.of(
        ApplyCommand.make(
          yield* Util,
          yield* Config,
          yield* Steps,
          yield* ApplyFilesService,
          yield* ApplyKeysService,
          yield* ApplyHostService,
          yield* StacksBuilderService,
          yield* StacksChannelsService,
          yield* StacksDeployService,
          yield* StacksHealthService,
          yield* StacksImagesService,
          yield* StacksQueueFoldersService,
          yield* StacksRenderService,
          yield* UpdatesReloadService,
          yield* UpdatesRolloutService,
          yield* SetupInstallService,
          yield* SafeguardsEarlyoomService,
          yield* SafeguardsUnitsService,
          yield* SafeguardsWslhostService,
          yield* SafeguardsStoragegcService,
          yield* NetworkHostsService,
          yield* NetworkSetupService,
          yield* CompanionsTemplateService,
          yield* StorageConvertService,
          yield* StorageEnsureService,
          yield* StoragePoolfoldersService,
          yield* HostAgentEnsureService,
        ),
      );
    }),
  );
}
