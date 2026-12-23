// The folders and files apply makes: the data folder's, each agent's, Docket's, the core's and each companion's, and
// the companion list and onboarding mark in each agent's home.
import { HUB_KEY_FILE } from '@agentlab/core/hub-companion';
import { AGENT_HOME, within } from '@agentlab/platform/cluster';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { chmodSync, chownSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { privateNetwork, type AgentCfg, type Cluster, type CompanionCfg } from '@/core/config.ts';
import { AGENT_UID, REPO, stamp, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { AgentsFolderService, NotAFolder, type AgentsFolder } from '@/features/agents/index.ts';
import { cloneRuntime } from '@/features/ios/index.ts';
import { NetworkGateService, type NetworkGate } from '@/features/network/index.ts';
import { CompanionsBuildService, type CompanionsBuild } from '@/features/companions/index.ts';
import { disks, StorageDisksService, type StorageDisks } from '@/features/storage/index.ts';
import { render } from '@/features/stacks/index.ts';
import { ApplyKeysService, type ApplyKeys } from './keys.service.ts';
import {
  claudeJsonSignedIn,
  companionListText,
  dataFolders,
  mountState,
  SIGN_INS,
  staleKeyIds,
  type ApplyFailure,
} from './utils/applied.ts';
import { swallowed } from './utils/steps.ts';

type Step = Effect.Effect<void, ApplyFailure>;

export interface ApplyFiles {
  // the data folder's own folders, root's or shared
  readonly folders: (cfg: Cluster, plan: Plan) => Step;
  // `path` and its missing parents owned by the agent user (else Docker creates them as root)
  readonly owned: (path: string, mode?: number, uid?: number) => Effect.Effect<void>;
  // 'ok' when ~/rel is a real folder all the way down, 'missing' when a part is absent, else why it was refused
  readonly mountPoint: (home: string, rel: string) => Effect.Effect<string>;
  // an agent's [volumes]: their sources and the mount points in its home
  readonly volumeFolders: (cfg: Cluster, a: AgentCfg, plan: Plan) => Step;
  // an agent's env file, its home folders, its volumes and File Browser's config
  readonly agentFiles: (cfg: Cluster, a: AgentCfg, plan: Plan) => Step;
  // Docket's folders and each agent's link key
  readonly docketFiles: (cfg: Cluster, plan: Plan) => Step;
  // the tinyauth secret, the tunnel token's copy and the gate's session key
  readonly coreFiles: (cfg: Cluster, plan: Plan) => Step;
  // the root-only tunnel token, readable by cloudflared's uid
  readonly tunnelTokenCopy: (cfg: Cluster, plan: Plan) => Step;
  // the root-only NetBird API token, readable by the gate's uid
  readonly netbirdTokenCopy: (cfg: Cluster, plan: Plan) => Step;
  // where the companion's checkout takes its updates from
  readonly upstreamRef: Effect.Effect<string, ApplyFailure>;
  // the agent's companion checkout, made from the template
  readonly seedCompanion: (cfg: Cluster, comp: CompanionCfg) => Step;
  // a companion's folders, checkout and keys
  readonly companionFiles: (cfg: Cluster, comp: CompanionCfg, plan: Plan) => Step;
  // ~/.agentlab/companions.json in each agent
  readonly companionLists: (cfg: Cluster, plan: Plan) => Step;
  // whether this home has a Claude Code or Codex login
  readonly signedIn: (home: string) => Effect.Effect<boolean, ApplyFailure>;
  // marks an agent with existing AI sign-ins as onboarded; false when there is nothing to adopt
  readonly adopt: (a: AgentCfg, plan: Plan) => Effect.Effect<boolean, ApplyFailure>;
}

export class ApplyFilesService extends Context.Service<ApplyFilesService, ApplyFiles>()(
  'agentlab/apply/ApplyFilesService',
) {
  static make(
    util: UtilApi,
    keys: ApplyKeys,
    agentFolders: AgentsFolder,
    gate: NetworkGate,
    build: CompanionsBuild,
    storageDisks: StorageDisks,
  ): ApplyFiles {
    // `rel` below `base`, made where missing (the agent's), and closed again
    const ensureDir = (base: string, rel: string): Effect.Effect<void, NotAFolder> =>
      Effect.flatMap(agentFolders.dir(base, rel), (dir) =>
        Effect.sync(() => {
          dir.close();
        }),
      );

    const owned = (path: string, mode = 0o755, uid = AGENT_UID): Effect.Effect<void> =>
      Effect.gen(function* owning() {
        const missing: string[] = [];
        let p = path;
        while (!(yield* util.exists(p))) {
          missing.push(p);
          p = dirname(p);
        }
        for (const m of missing.toReversed()) {
          yield* Effect.sync(() => {
            mkdirSync(m, mode);
          });
          yield* util.chown(m, uid);
        }
      });

    const folders = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* making() {
        const data = cfg.data;
        const { priv, shared } = dataFolders(cfg);
        for (const path of [...priv, ...shared]) {
          if (yield* util.isDir(path)) continue;
          const mode = priv.includes(path) ? 0o700 : 0o755;
          yield* plan.change(
            `create ${path}`,
            null,
            Effect.sync(() => {
              mkdirSync(path, { recursive: true, mode });
            }),
          );
        }
        // the gate writes its audit log as its own uid, in a folder of its own that nothing else can open
        const gateAudit = `${data}/${render.AUDIT_DIR}/gate`;
        const audit = yield* Effect.sync(() => lstatSync(gateAudit, { throwIfNoEntry: false }));
        if ((yield* util.isRoot) && audit?.isDirectory() && audit.uid !== render.GATE_UID)
          yield* plan.change(
            `give ${gateAudit} to the gate`,
            null,
            Effect.gen(function* giving() {
              yield* util.chown(gateAudit, render.GATE_UID);
              yield* Effect.sync(() => {
                chmodSync(gateAudit, 0o700);
              });
            }),
          );
        // earlier applies made it the agent user's; it holds every agent's File Browser folder, so it is root's
        const files = yield* Effect.sync(() => lstatSync(`${data}/files`, { throwIfNoEntry: false }));
        if (files?.isDirectory() && files.uid !== 0)
          yield* plan.change(
            `give ${data}/files back to root`,
            null,
            Effect.sync(() => {
              chownSync(`${data}/files`, 0, 0);
            }),
          );
      });

    const mountPoint = (home: string, rel: string): Effect.Effect<string> =>
      Effect.try({
        try: () => {
          new SafeFolder(home, rel).close();
        },
        catch: (error) => error,
      }).pipe(
        Effect.as('ok'),
        Effect.catch((error) => Effect.succeed(mountState(error))),
      );

    const volumeFolders = (cfg: Cluster, a: AgentCfg, plan: Plan): Step =>
      Effect.gen(function* volumes() {
        for (const v of render.volumesOf(cfg, a)) {
          if (!(yield* util.isDir(v.source))) {
            if (!v.default_source)
              yield* util.warn(`[volumes.${v.name}] source ${v.source} is missing: mount or create it`);
            else
              yield* plan.change(
                `create ${v.source} (volume ${v.name})`,
                null,
                Effect.gen(function* creating() {
                  yield* Effect.sync(() => {
                    mkdirSync(dirname(v.source), { recursive: true, mode: 0o755 });
                  });
                  yield* owned(v.source);
                }),
              );
          }
          if (!within(v.target, AGENT_HOME)) continue;
          // The home is the agent's to write: every part is opened without following links, so root never creates or
          // chowns a folder through a link the agent planted.
          const home = `${a.path}/home`;
          const rel = v.target.slice(AGENT_HOME.length + 1);
          const state = yield* mountPoint(home, rel);
          if (state === 'ok') continue;
          if (state !== 'missing') {
            yield* util.warn(
              `volume ${v.name}: ~/${rel} in ${a.id}'s home is not a plain folder (${state}); left as it is`,
            );
            continue;
          }
          yield* plan.change(
            `create ${home}/${rel} (where ${a.id} mounts volume ${v.name})`,
            null,
            Effect.sync(() => {
              new SafeFolder(home, rel, { create: true }).close();
            }),
          );
        }
      });

    // File Browser's config as the folder has it, undefined when it can't be read
    const filesText = (folder: string): Effect.Effect<string | null | undefined> =>
      swallowed(
        Effect.sync(() => {
          using f = new SafeFolder(dirname(folder), basename(folder));
          return f.read('config.yaml');
        }),
        undefined,
      );

    const agentFiles = (cfg: Cluster, a: AgentCfg, plan: Plan): Step =>
      Effect.gen(function* filing() {
        const env = `${cfg.data}/secrets/agents/${a.id}.env`;
        if (!(yield* util.exists(env)))
          yield* plan.change(`create ${env} (the agent's extra environment, empty)`, null, keys.secretFile(env, ''));
        // the agent's home is the agent's to change: nothing below is made or changed through a link it put there
        const userdata = 'home/.t3/userdata'; // must exist before deploy, or Docker creates it as root
        if (!(yield* util.isDir(`${a.path}/${userdata}`)))
          yield* plan.change(`create ${a.path}/${userdata}`, null, agentFolders.refused(ensureDir(a.path, userdata)));
        for (const sub of disks.NOCOW) {
          if (yield* agentFolders.refused(storageDisks.wantsNocow(a.path, sub)))
            yield* plan.change(
              `turn off copy-on-write for ${a.path}/${sub} (busy databases)`,
              null,
              agentFolders.refused(storageDisks.nocow(a.path, sub)),
            );
        }
        yield* volumeFolders(cfg, a, plan);
        // the iOS mounts land in the home: made first as the agent's, or Docker makes x86sim's folders root's
        const x86 = 'home/.local/share/x86sim';
        const iosMounts = cfg.ios.enabled ? ['applesim', 'devicemodels', `runtimes/${cfg.ios.runtime}`] : [];
        for (const rel of iosMounts.map((m) => `${x86}/${m}`)) {
          if (!(yield* util.isDir(`${a.path}/${rel}`)))
            yield* plan.change(`create ${a.path}/${rel}`, null, agentFolders.refused(ensureDir(a.path, rel)));
        }
        yield* cloneRuntime(util, cfg, a, plan);
        // File Browser's folder, which its container (the agent's uid) writes; <data>/files itself is root's
        const folder = render.filesData(cfg, a);
        const text = render.filesConfig();
        if ((yield* filesText(folder)) !== text) {
          yield* plan.change(
            `write the file manager config for ${a.id}`,
            null,
            agentFolders.refused(
              Effect.acquireUseRelease(
                agentFolders.dir(dirname(folder), basename(folder)),
                (f) =>
                  Effect.sync(() => {
                    f.write('config.yaml', text, { mode: 0o600 });
                  }),
                (f) =>
                  Effect.sync(() => {
                    f.close();
                  }),
              ),
            ),
          );
        }
      });

    const docketFiles = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* docketing() {
        const data = `${cfg.data}/docket`;
        const secrets = `${cfg.data}/${render.DOCKET_SECRETS_DIR}`;
        for (const path of [data, secrets, `${secrets}/links`, `${secrets}/linear`]) {
          if (yield* util.isDir(path)) continue;
          yield* plan.change(
            `create ${path}`,
            null,
            Effect.gen(function* creating() {
              yield* Effect.sync(() => {
                mkdirSync(path, { recursive: true, mode: 0o700 });
              });
              yield* util.chown(path, render.DOCKET_UID);
              yield* Effect.sync(() => {
                chmodSync(path, 0o700);
              });
            }),
          );
        }
        for (const a of cfg.agents) {
          const mine = `${secrets}/links/${a.id}.key`;
          const home = `${a.path}/home`;
          const theirs = yield* keys.agentKeyOf(home, render.DOCKET_LINK_KEY);
          const have = yield* keys.read(mine);
          if (have && have === theirs) continue;
          yield* plan.change(
            `create the Docket link key of agent ${a.id}`,
            null,
            Effect.gen(function* linking() {
              const earlier = (yield* keys.read(mine)) || theirs;
              const key = earlier || (yield* keys.token(32));
              yield* keys.secretFile(mine, `${key}\n`, render.DOCKET_UID);
              yield* keys.writeAgentKey(home, render.DOCKET_LINK_KEY, key);
            }),
          );
        }
        const links = `${secrets}/links`;
        const ids = new Set(cfg.agents.map((a) => a.id));
        const names = (yield* util.isDir(links)) ? yield* Effect.sync(() => readdirSync(links)) : [];
        // a removed agent's key: the service may never dial it again
        for (const id of staleKeyIds(names, ids))
          yield* plan.change(
            `remove the Docket link key of ${id}`,
            null,
            Effect.sync(() => {
              unlinkSync(join(links, `${id}.key`));
            }),
          );
        // the service checks the gate's proofs itself: a copy of the session key it can read (the gate's is its uid's only)
        const gateKey = yield* gate.secret(cfg, 'key');
        const copy = `${secrets}/${render.DOCKET_GATE_KEY}`;
        if (gateKey && (yield* keys.read(copy)) !== gateKey)
          yield* plan.change(
            "copy the gate's session key for Docket",
            null,
            keys.secretFile(copy, gateKey, render.DOCKET_UID),
          );
      });

    const tunnelTokenCopy = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* copying() {
        const src = `${cfg.data}/secrets/cloudflare-tunnel.token`;
        const folder = `${cfg.data}/${render.TUNNEL_TOKEN_DIR}`;
        const dst = `${folder}/token`;
        const tokenText = yield* util.readText(src);
        if (tokenText === undefined) return;
        const value = tokenText.trim();
        const current = yield* util.readText(dst);
        const owner = yield* Effect.sync(() => statSync(dst, { throwIfNoEntry: false })?.uid);
        if (current === value && owner === render.CLOUDFLARED_UID) return;
        yield* plan.change(
          'give the tunnel container its copy of the tunnel token',
          null,
          Effect.gen(function* giving() {
            yield* Effect.sync(() => {
              mkdirSync(folder, { recursive: true, mode: 0o700 });
            });
            yield* util.writeIfChanged(dst, value, 0o400);
            for (const [path, mode] of [
              [dst, 0o400],
              [folder, 0o500],
            ] as const) {
              yield* util.chown(path, render.CLOUDFLARED_UID);
              yield* Effect.sync(() => {
                chmodSync(path, mode);
              });
            }
          }),
        );
      });

    // the gate reads NetBird's API with the token `agentctl secret set netbird-token` saved (root's); its copy is the
    // gate's uid's alone
    const netbirdTokenCopy = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* copying() {
        const token = ((yield* util.readText(`${cfg.data}/secrets/netbird-token`)) ?? '').trim();
        if (!token || (yield* gate.secret(cfg, 'netbird-token')) === token) return;
        yield* plan.change(
          'give the gate its copy of the NetBird token',
          null,
          Effect.asVoid(gate.save(cfg, 'netbird-token', token)),
        );
      });

    const coreFiles = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* coring() {
        if (cfg.auth.mode === 'tinyauth') {
          const path = `${cfg.data}/secrets/tinyauth-secret.txt`;
          if (!(yield* util.exists(path)))
            yield* plan.change(
              'create the tinyauth session secret',
              null,
              Effect.flatMap(keys.token(16), (secret) => keys.secretFile(path, secret)),
            );
        }
        if (privateNetwork(cfg)) yield* tunnelTokenCopy(cfg, plan);
        if (cfg.auth.mode === 'netbird') yield* netbirdTokenCopy(cfg, plan);
        if (cfg.auth.mode !== 'none' && !(yield* gate.secret(cfg, 'key'))) {
          // before the core deploys: without it the hub lets nobody in; rotating it signs everyone out
          yield* plan.change(
            "create the gate's session key",
            null,
            Effect.flatMap(keys.token(32), (secret) => gate.save(cfg, 'key', secret)),
          );
        }
      });

    const upstreamRef: Effect.Effect<string, ApplyFailure> = Effect.suspend(() =>
      Effect.map(util.run(['git', '-C', REPO, 'remote', 'get-url', 'origin'], { check: false }), ([rc, out]) =>
        rc === 0 && out.trim() ? out.trim() : REPO,
      ),
    );

    // The agent's companion checkout is made root's and filled through the open folder, so no link the agent puts in
    // its way or in it is followed; the agent's once whole (chown -R follows no links).
    const seedCompanion = (cfg: Cluster, comp: CompanionCfg): Step =>
      Effect.gen(function* seeding() {
        const agent = render.agentOf(cfg, comp).path;
        const rel = relative(agent, render.companionCheckout(cfg, comp));
        yield* Effect.acquireUseRelease(
          agentFolders.dir(agent, rel, true, 0),
          (dir) =>
            Effect.gen(function* filling() {
              const owner = yield* Effect.sync(() => statSync(dir.proc).uid);
              if (owner !== 0)
                return yield* new NotAFolder(
                  `${agent}/${rel} appeared while agentctl seeded it; remove it, then run agentctl apply again`,
                );
              const dst = dir.proc;
              // cpSync takes the fd link itself for a file
              yield* build.writeTemplate(`${dst}/.`);
              const git = ['git', '-C', dst, '-c', 'user.name=agentlab', '-c', 'user.email=agentlab@localhost'];
              const version = yield* build.version();
              const upstream = yield* upstreamRef;
              for (const cmd of [
                ['init', '-q', '-b', 'main'],
                ['add', '-A'],
                ['commit', '-q', '-m', `from agentlab ${version}`],
                ['branch', 'template'],
                ['remote', 'add', 'upstream', upstream],
              ]) {
                yield* util.run([...git, ...cmd]);
              }
              yield* util.run(['chown', '-R', `${AGENT_UID}:${AGENT_UID}`, '.'], { cwd: dst });
            }),
          (dir) =>
            Effect.sync(() => {
              dir.close();
            }),
        );
      });

    const companionFiles = (cfg: Cluster, comp: CompanionCfg, plan: Plan): Step =>
      Effect.gen(function* companioning() {
        const { data } = cfg;
        const { name } = comp;
        const a = render.agentOf(cfg, comp);
        const home = a.path;
        for (const path of [`${data}/companions/${name}`, `${data}/secrets/companions/${name}`]) {
          if (!(yield* util.isDir(path)))
            yield* plan.change(`create ${path}`, null, owned(path, path.includes('/secrets/') ? 0o700 : 0o755));
        }
        // in the agent's files: never made through a link the agent put there
        for (const rel of ['home/.t3/userdata', 'workspace/.companion', 'home/.config/agent', 'workspace/companions']) {
          if (!(yield* util.isDir(`${home}/${rel}`)))
            yield* plan.change(`create ${home}/${rel}`, null, agentFolders.refused(ensureDir(home, rel)));
        }
        const checkout = render.companionCheckout(cfg, comp);
        if (!(yield* util.exists(checkout))) {
          yield* plan.change(
            `seed ${checkout} from the companion template (once; the agent owns it after)`,
            null,
            agentFolders.refused(seedCompanion(cfg, comp)),
          );
        }
        // its own bridge key, which tells the agent which companion calls; one an earlier companion has too (they once
        // shared one) is made new
        const mine = `${data}/secrets/companions/${name}/agent-key.txt`;
        const kept = yield* keys.read(mine);
        const earlier = cfg.companions.slice(0, cfg.companions.indexOf(comp));
        let shared = false;
        for (const c of earlier) {
          if (render.agentOf(cfg, c).id === a.id && (yield* keys.bridgeKey(cfg, c)) === kept) {
            shared = true;
            break;
          }
        }
        const rel = `${render.BRIDGE_KEYS}/${name}.key`;
        if (!kept || shared || (yield* keys.agentKeyOf(`${home}/home`, rel)) !== kept) {
          yield* plan.change(
            `give ${name} its own bridge key into agent ${a.id}`,
            null,
            Effect.gen(function* giving() {
              const key = kept && !shared ? kept : yield* keys.token(32);
              yield* keys.secretFile(mine, key, AGENT_UID);
              yield* keys.writeAgentKey(`${home}/home`, rel, key);
            }),
          );
        }
        const hubKey = `${data}/secrets/companions/${name}/${HUB_KEY_FILE}`;
        if (!(yield* util.exists(hubKey))) {
          yield* plan.change(
            `create the key the hub calls ${name}'s API with`,
            null,
            Effect.flatMap(keys.token(32), (secret) => keys.secretFile(hubKey, secret, AGENT_UID)),
          );
        }
      });

    const companionLists = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* listing() {
        for (const a of cfg.agents) {
          const home = `${a.path}/home`;
          const text = companionListText(cfg, a);
          if (!(yield* util.isDir(home))) continue;
          // no folder yet: written below
          const current = yield* swallowed(
            agentFolders.within(home, '.agentlab', false, (f) => f.read('companions.json')),
            undefined,
          );
          if (current === text) continue;
          yield* plan.change(
            `update the companion list of ${a.id}`,
            null,
            agentFolders.within(home, '.agentlab', true, (f) => f.write('companions.json', text)),
          );
        }
      });

    const signedIn = (home: string): Effect.Effect<boolean, ApplyFailure> =>
      Effect.gen(function* checking() {
        for (const [folder, name] of SIGN_INS) {
          // no such folder: not signed in this way
          const found = yield* swallowed(
            agentFolders.within(home, folder, false, (f) => f.read(name)),
            null,
          );
          if (found !== null) return true;
        }
        const text = yield* agentFolders.within(home, '', false, (f) => f.read('.claude.json', 16 * 2 ** 20));
        return claudeJsonSignedIn(text);
      });

    const adopt = (a: AgentCfg, plan: Plan): Effect.Effect<boolean, ApplyFailure> =>
      Effect.gen(function* adopting() {
        const home = `${a.path}/home`;
        if (!(yield* util.isDir(home)) || !(yield* signedIn(home))) return false;
        // no folder yet: not onboarded
        const onboarded = yield* swallowed(
          agentFolders.within(home, '.config/agent', false, (f) => f.exists('onboarded')),
          false,
        );
        if (onboarded) return false;
        yield* plan.change(
          `mark ${a.id} onboarded (it already has AI sign-ins)`,
          null,
          agentFolders.within(home, '.config/agent', true, (f) =>
            f.write('onboarded', `${JSON.stringify({ at: stamp(true), by: 'agentctl adopt' })}\n`),
          ),
        );
        return true;
      });

    return {
      folders,
      owned,
      mountPoint,
      volumeFolders,
      agentFiles,
      docketFiles,
      coreFiles,
      tunnelTokenCopy,
      netbirdTokenCopy,
      upstreamRef,
      seedCompanion,
      companionFiles,
      companionLists,
      signedIn,
      adopt,
    };
  }

  static layer: Layer.Layer<
    ApplyFilesService,
    never,
    Util | ApplyKeysService | AgentsFolderService | NetworkGateService | CompanionsBuildService | StorageDisksService
  > = Layer.effect(
    ApplyFilesService,
    Effect.gen(function* made() {
      return ApplyFilesService.of(
        ApplyFilesService.make(
          yield* Util,
          yield* ApplyKeysService,
          yield* AgentsFolderService,
          yield* NetworkGateService,
          yield* CompanionsBuildService,
          yield* StorageDisksService,
        ),
      );
    }),
  );
}
