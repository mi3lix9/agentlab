// The keys apply makes and keeps: the agents' Accounts keys, the approval keys, the companions' bridge keys and the
// chats handed to an agent's Accounts app.
import { companionThreads } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { HOST_AGENT_ID, person, type Cluster, type CompanionCfg } from '@/core/config.ts';
import { AGENT_UID, Util, type Owner, type Plan, type UtilApi } from '@/core/util.ts';
import { AgentsFolderService, type AgentsFolder } from '@/features/agents/index.ts';
import { channels, render } from '@/features/stacks/index.ts';
import {
  ACCOUNTS_STATE,
  BRIDGED_SEED,
  bridgedSeedText,
  publicKeyOf,
  staleKeyIds,
  stepRecorded,
  type ApplyFailure,
} from './utils/applied.ts';
import { swallowed } from './utils/steps.ts';

type Step = Effect.Effect<void, ApplyFailure>;

export interface ApplyKeys {
  // a file's text without its trailing white space, '' when there is none
  readonly read: (path: string) => Effect.Effect<string>;
  // `bytes` random bytes as hex
  readonly token: (bytes: number) => Effect.Effect<string>;
  // a secret file: 0600, `owner`'s when given
  readonly secretFile: (path: string, text: string, owner?: number) => Effect.Effect<void>;
  // a key file in the agent's home (`rel`), read without following the agent's links; '' when there is none
  readonly agentKeyOf: (home: string, rel: string) => Effect.Effect<string>;
  // a key into the agent's home (`rel`), through no link of the agent's, the agent's own 0600
  readonly writeAgentKey: (home: string, rel: string, key: string) => Step;
  // a companion's bridge key as the companion has it, '' when there is none
  readonly bridgeKey: (cfg: Cluster, comp: CompanionCfg) => Effect.Effect<string>;
  // whether `path` is root's and the gate's group's, with `mode`: what lets the gate read the Accounts keys
  readonly gateReadable: (path: string, mode: number) => Effect.Effect<boolean>;
  // each agent's Accounts key: the hub's, the gate's and the agent's copy
  readonly accountsKeys: (cfg: Cluster, plan: Plan) => Step;
  // the keys of the owner's approvals: the hub's, each channels service's and the agents' public ones
  readonly approvalKeys: (cfg: Cluster, plan: Plan) => Step;
  // removes the bridge keys of companions no longer on the agent
  readonly staleBridgeKeys: (cfg: Cluster, plan: Plan) => Step;
  // once per agent: the chats its companions started, handed to its Accounts app
  readonly bridgedSeeds: (cfg: Cluster, plan: Plan) => Step;
}

export class ApplyKeysService extends Context.Service<ApplyKeysService, ApplyKeys>()(
  'agentlab/apply/ApplyKeysService',
) {
  static make(util: UtilApi, folders: AgentsFolder): ApplyKeys {
    const read = (path: string): Effect.Effect<string> =>
      Effect.map(util.readText(path), (text) => (text ?? '').trim());

    const token = (bytes: number): Effect.Effect<string> => Effect.sync(() => randomBytes(bytes).toString('hex'));

    const secretFile = (path: string, text: string, owner?: number): Effect.Effect<void> =>
      util.writeAtomic(path, text, 0o600, owner === undefined ? undefined : { uid: owner, gid: owner });

    const agentKeyOf = (home: string, rel: string): Effect.Effect<string> =>
      Effect.gen(function* reading() {
        if (!(yield* util.isDir(home))) return '';
        return yield* swallowed(
          folders.within(home, dirname(rel), false, (f) =>
            Effect.map(f.read(basename(rel)), (text) => (text ?? '').trim()),
          ),
          '',
        );
      });

    const writeAgentKey = (home: string, rel: string, key: string): Step =>
      Effect.gen(function* writing() {
        if (!(yield* util.isDir(home))) {
          const made = yield* folders.dir(dirname(home), basename(home));
          yield* Effect.sync(() => {
            made.close();
          });
        }
        yield* folders.within(home, dirname(rel), true, (f) => f.write(basename(rel), `${key}\n`, AGENT_UID, 0o600));
      });

    const bridgeKey = (cfg: Cluster, comp: CompanionCfg): Effect.Effect<string> =>
      read(`${cfg.data}/secrets/companions/${comp.name}/agent-key.txt`);

    const gateReadable = (path: string, mode: number): Effect.Effect<boolean> =>
      Effect.sync(() => {
        const st = statSync(path, { throwIfNoEntry: false });
        return st?.uid === 0 && st.gid === render.GATE_UID && (st.mode & 0o777) === mode;
      });

    // the names in a folder when it is one, else none
    const namesIn = (dir: string): Effect.Effect<string[]> =>
      Effect.gen(function* listing() {
        return (yield* util.isDir(dir)) ? yield* Effect.sync(() => readdirSync(dir)) : [];
      });

    // a private Ed25519 key (PKCS#8 PEM) made at `path`, readable by its owner alone
    const signingKey = (path: string, owner: Owner): Effect.Effect<void> =>
      Effect.gen(function* signing() {
        const pem = yield* Effect.sync(() =>
          generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        );
        yield* util.writeAtomic(path, pem, 0o600, owner);
      });

    // the public key (SPKI PEM) of the private key at `path`, '' while there is none
    const publicOf = (path: string): Effect.Effect<string> =>
      Effect.flatMap(read(path), (pem) => Effect.sync(() => publicKeyOf(pem)));

    const accountsKeys = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* accounting() {
        const dir = `${cfg.data}/${render.ACCOUNTS_KEYS_DIR}`;
        if (!(yield* gateReadable(dir, 0o750)))
          yield* plan.change(
            `let the gate's group read ${dir}`,
            null,
            Effect.sync(() => {
              mkdirSync(dir, { recursive: true, mode: 0o750 });
              chownSync(dir, 0, render.GATE_UID);
              chmodSync(dir, 0o750);
            }),
          );
        const homes: [string, string][] = cfg.agents.map((a) => [a.id, `${a.path}/home`]);
        if (cfg.host_agent.enabled) homes.push([HOST_AGENT_ID, cfg.host_agent.home]);
        for (const [id, home] of homes) {
          const mine = `${dir}/${id}.key`;
          const host = id === HOST_AGENT_ID;
          const theirs = host
            ? yield* read(`${home}/${render.ACCOUNTS_KEY}`)
            : yield* agentKeyOf(home, render.ACCOUNTS_KEY);
          const have = yield* read(mine);
          if (have && have === theirs) {
            if (!(yield* gateReadable(mine, 0o640)))
              yield* plan.change(
                `let the gate's group read the Accounts key of agent ${id}`,
                null,
                Effect.sync(() => {
                  chownSync(mine, 0, render.GATE_UID);
                  chmodSync(mine, 0o640);
                }),
              );
            continue;
          }
          yield* plan.change(
            `create the Accounts key of agent ${id}`,
            null,
            Effect.gen(function* making() {
              const earlier = (yield* read(mine)) || theirs;
              const key = earlier || (yield* token(32));
              yield* util.writeAtomic(mine, `${key}\n`, 0o640, { uid: 0, gid: render.GATE_UID });
              if (host) {
                yield* Effect.sync(() => {
                  mkdirSync(dirname(`${home}/${render.ACCOUNTS_KEY}`), { recursive: true, mode: 0o700 });
                });
                yield* secretFile(`${home}/${render.ACCOUNTS_KEY}`, `${key}\n`);
              } else yield* writeAgentKey(home, render.ACCOUNTS_KEY, key);
            }),
          );
        }
        const ids = new Set(homes.map(([id]) => id));
        // a removed agent's key: nobody calls it with that any more
        for (const id of staleKeyIds(yield* namesIn(dir), ids))
          yield* plan.change(
            `remove the Accounts key of ${id}`,
            null,
            Effect.sync(() => {
              unlinkSync(join(dir, `${id}.key`));
            }),
          );
      });

    const approvalKeys = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* approving() {
        const hubKey = `${cfg.data}/${render.HUB_APPROVAL_KEY}`;
        if (!(yield* read(hubKey)))
          yield* plan.change("create the hub's approval key", null, signingKey(hubKey, { uid: 0, gid: 0 }));
        const people = new Set(channels.people(cfg));
        for (const who of people) {
          const key = channels.approvalKey(cfg, who);
          if (!(yield* read(key)))
            yield* plan.change(
              `create ${who}'s channels approval key`,
              null,
              signingKey(key, { uid: channels.CHANNELS_UID, gid: channels.CHANNELS_UID }),
            );
        }
        const root = `${cfg.data}/${render.APPROVERS_DIR}`;
        // each agent, and the host agent (its owner the first admin), which reads its folder in place
        const approvers = cfg.agents.map((a) => ({ id: a.id, owner: a.owner }));
        if (cfg.host_agent.enabled) approvers.push({ id: HOST_AGENT_ID, owner: cfg.auth.admins[0] ?? '' });
        for (const a of approvers) {
          const who = person(a.owner);
          const want: Record<string, string> = {
            'hub.pub': yield* publicOf(hubKey),
            'chat.pub': people.has(who) ? yield* publicOf(channels.approvalKey(cfg, who)) : '',
          };
          const dir = `${root}/${a.id}`;
          for (const [name, text] of Object.entries(want)) {
            if ((yield* read(`${dir}/${name}`)) === text.trim()) continue;
            yield* plan.change(
              `${text ? 'write' : 'remove'} ${name} for agent ${a.id}'s approvals`,
              null,
              text
                ? util.writeAtomic(`${dir}/${name}`, text, 0o644, { uid: 0, gid: 0 })
                : Effect.sync(() => {
                    unlinkSync(`${dir}/${name}`);
                  }),
            );
          }
        }
        // an agent that is gone keeps no keys that would still check approvals
        const kept = new Set(approvers.map((a) => a.id));
        for (const id of (yield* namesIn(root)).filter((n) => !kept.has(n)))
          yield* plan.change(
            `remove the approvals of agent ${id}, which is gone`,
            null,
            Effect.sync(() => {
              rmSync(`${root}/${id}`, { recursive: true, force: true });
            }),
          );
      });

    const staleBridgeKeys = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* removing() {
        for (const a of cfg.agents) {
          const home = `${a.path}/home`;
          const names = new Set(
            cfg.companions.filter((c) => render.agentOf(cfg, c).id === a.id).map((c) => `${c.name}.key`),
          );
          const found = yield* swallowed(
            folders.within(home, render.BRIDGE_KEYS, false, (f) => f.names('.key')),
            null,
          );
          if (found === null) continue; // none yet
          for (const name of found.filter((n) => !names.has(n)))
            yield* plan.change(
              `remove the bridge key of ${name.slice(0, -4)} from agent ${a.id}`,
              null,
              folders.within(home, render.BRIDGE_KEYS, false, (f) => f.remove(name)),
            );
        }
      });

    // whether the agent's Accounts app recorded one-time step `step` in its .migrations.json
    const accountsStepDone = (home: string, step: string): Effect.Effect<boolean> =>
      Effect.map(
        swallowed(
          folders.within(home, ACCOUNTS_STATE, false, (f) => f.readJson('.migrations.json')),
          null,
        ),
        // its Accounts app never started: no file, nothing recorded
        (did) => stepRecorded(did, step),
      );

    const bridgedSeeds = (cfg: Cluster, plan: Plan): Step =>
      Effect.gen(function* seeding() {
        for (const a of cfg.agents) {
          const home = `${a.path}/home`;
          if (!(yield* util.isDir(home)) || (yield* accountsStepDone(home, 'bridged-threads'))) continue;
          const seed: Record<string, string[]> = {};
          for (const c of cfg.companions.filter((c) => render.agentOf(cfg, c).id === a.id)) {
            const threads = yield* Effect.sync(() => companionThreads(`${cfg.data}/companions/${c.name}/companion.db`));
            if (threads.length) seed[c.name] = threads;
          }
          const count = Object.values(seed).flat().length;
          if (!count) continue;
          const text = bridgedSeedText(seed);
          // no folder yet: written below
          const current = yield* swallowed(
            folders.within(home, '.agentlab', false, (f) => f.read(BRIDGED_SEED, 16 * 2 ** 20)),
            undefined,
          );
          if (current === text) continue;
          yield* plan.change(
            `hand agent ${a.id} the ${count} chats its companions started`,
            null,
            folders.within(home, '.agentlab', true, (f) => f.write(BRIDGED_SEED, text)),
          );
        }
      });

    return {
      read,
      token,
      secretFile,
      agentKeyOf,
      writeAgentKey,
      bridgeKey,
      gateReadable,
      accountsKeys,
      approvalKeys,
      staleBridgeKeys,
      bridgedSeeds,
    };
  }

  static layer: Layer.Layer<ApplyKeysService, never, Util | AgentsFolderService> = Layer.effect(
    ApplyKeysService,
    Effect.gen(function* made() {
      return ApplyKeysService.of(ApplyKeysService.make(yield* Util, yield* AgentsFolderService));
    }),
  );
}
