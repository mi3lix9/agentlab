// The keys an agent's Accounts app checks: the hub's and the gate's (every route but the companions'), and each
// companion's own bridge key, which says which companion calls.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import {
  chownSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { sign, verify } from 'node:crypto';
import { HOST_AGENT_ID, type Cluster } from '#agentctl/src/core/config.ts';
import { Plan } from '#agentctl/src/core/util.ts';
import { environment } from '#agentctl/src/features/host-agent/utils/hostagent.ts';
import {
  channels,
  render,
  StacksChannelsService,
  StacksPinsService,
  StacksRenderService,
} from '#agentctl/src/features/stacks/index.ts';
import { Checks, type Check } from '#agentctl/src/features/stacks/utils/health.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { BASE, quiet, REPO as REPO_ROOT, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;

const COMPANIONS =
  '\n[[companions]]\nname = "leafy"\nagent = "sara"\n\n[[companions]]\nname = "sage"\nagent = "sara"\n';

const util = utilWith();
const { keys, files } = applyWith(util);
const rendering = StacksRenderService.make(util, StacksPinsService.make(util));
const plan = (): Plan => new Plan(false, util);

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + COMPANIONS);
  for (const a of cfg.agents) mkdirSync(`${a.path}/home`, { recursive: true });
  for (const c of cfg.companions) mkdirSync(render.companionCheckout(cfg, c), { recursive: true }); // seeded already
});

afterEach(() => {
  done();
});

const read = (path: string): string => readFileSync(path, 'utf8').trim();
const sara = (): string => `${cfg.agents[0]?.path}/home`;

describe("an agent's Accounts key", () => {
  test('the same key in the secrets the hub and the gate read and in the agent; kept on the next apply', async () => {
    await Effect.runPromise(keys.accountsKeys(cfg, plan()));
    const dir = `${tmp}/${render.ACCOUNTS_KEYS_DIR}`;
    expect(readdirSync(dir).sort()).toEqual(['omar.key', 'sara.key']);
    const key = read(`${dir}/sara.key`);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(read(`${sara()}/${render.ACCOUNTS_KEY}`)).toBe(key);
    expect(read(`${dir}/omar.key`)).not.toBe(key);
    const st = statSync(`${dir}/sara.key`);
    expect([st.uid, st.gid, st.mode & 0o777]).toEqual([0, render.GATE_UID, 0o640]);
    expect(statSync(`${sara()}/${render.ACCOUNTS_KEY}`).mode & 0o777).toBe(0o600);
    await Effect.runPromise(keys.accountsKeys(cfg, plan()));
    expect(read(`${dir}/sara.key`)).toBe(key);
  });

  test("never written through a link the agent made, and a removed agent's key goes", async () => {
    mkdirSync(`${tmp}/outside`);
    symlinkSync(`${tmp}/outside`, `${sara()}/.config`);
    await Effect.runPromise(keys.accountsKeys(cfg, plan())).catch(() => undefined);
    expect(readdirSync(`${tmp}/outside`)).toEqual([]);
    writeFileSync(`${tmp}/${render.ACCOUNTS_KEYS_DIR}/gone.key`, 'x');
    await Effect.runPromise(keys.accountsKeys({ ...cfg, agents: cfg.agents.slice(1) }, plan()));
    expect(readdirSync(`${tmp}/${render.ACCOUNTS_KEYS_DIR}`)).toEqual(['omar.key']);
  });
});

describe("a companion's bridge key", () => {
  const mine = (name: string): string => `${tmp}/secrets/companions/${name}/agent-key.txt`;
  const theirs = (name: string): string => `${sara()}/${render.BRIDGE_KEYS}/${name}.key`;

  test("each its own, in the agent under the companion's name", async () => {
    for (const c of cfg.companions) await Effect.runPromise(files.companionFiles(cfg, c, plan()));
    expect(read(mine('leafy'))).toBe(read(theirs('leafy')));
    expect(read(mine('sage'))).toBe(read(theirs('sage')));
    expect(read(mine('leafy'))).not.toBe(read(mine('sage')));
  });

  test("the shared key of before stays the first companion's alone; the others get their own", async () => {
    for (const c of cfg.companions) {
      mkdirSync(`${tmp}/secrets/companions/${c.name}`, { recursive: true });
      writeFileSync(mine(c.name), 'shared');
    }
    mkdirSync(`${sara()}/.config/agent`, { recursive: true });
    writeFileSync(`${sara()}/.config/agent/bridge-key`, 'shared');
    for (const c of cfg.companions) await Effect.runPromise(files.companionFiles(cfg, c, plan()));
    expect([read(mine('leafy')), read(theirs('leafy'))]).toEqual(['shared', 'shared']); // nothing to restart
    expect(read(mine('sage'))).not.toBe('shared');
    expect(read(theirs('sage'))).toBe(read(mine('sage')));
  });

  test('a companion no longer on the agent loses its key there', async () => {
    for (const c of cfg.companions) await Effect.runPromise(files.companionFiles(cfg, c, plan()));
    await Effect.runPromise(keys.staleBridgeKeys({ ...cfg, companions: cfg.companions.slice(0, 1) }, plan()));
    expect(existsSync(theirs('leafy'))).toBe(true);
    expect(existsSync(theirs('sage'))).toBe(false);
  });
});

describe("the owner's approval keys", () => {
  const agentDoc = async (id: string) => {
    const a = cfg.agents.find((x) => x.id === id);
    if (!a) throw new Error(id);
    return ((await Effect.runPromise(rendering.agent(cfg, a))) as { services: { agent: { volumes: string[] } } })
      .services.agent;
  };

  test('private keys with the hub and the channels service alone; each agent gets only the public keys, read-only', async () => {
    await Effect.runPromise(StacksChannelsService.make(util).files(cfg, plan()));
    await Effect.runPromise(keys.approvalKeys(cfg, plan()));
    const hubKey = `${tmp}/${render.HUB_APPROVAL_KEY}`;
    expect(channels.people(cfg)).toHaveLength(1); // sara's, for her companions
    const chatKey = channels.approvalKey(cfg, channels.people(cfg)[0] ?? '');
    const st = (p: string) => statSync(p);
    expect([st(hubKey).uid, st(hubKey).mode & 0o777]).toEqual([0, 0o600]);
    expect([st(chatKey).uid, st(chatKey).mode & 0o777]).toEqual([channels.CHANNELS_UID, 0o600]);
    const pubs = `${tmp}/${render.APPROVERS_DIR}`;
    expect(readdirSync(`${pubs}/sara`).sort()).toEqual(['chat.pub', 'hub.pub']);
    expect(readdirSync(`${pubs}/omar`)).toEqual(['hub.pub']); // no channels service: only the hub approves
    // each public key checks what its private key signs
    for (const [key, pub] of [
      [hubKey, `${pubs}/sara/hub.pub`],
      [chatKey, `${pubs}/sara/chat.pub`],
    ] as const) {
      const sig = sign(null, Buffer.from('watch_merge'), readFileSync(key, 'utf8'));
      expect(verify(null, Buffer.from('watch_merge'), readFileSync(pub, 'utf8'), sig)).toBe(true);
      expect(readFileSync(pub, 'utf8')).not.toContain('PRIVATE');
    }
    const sarasDoc = await agentDoc('sara');
    expect(sarasDoc.volumes).toContain(`${pubs}/sara:${render.APPROVERS_MOUNT}:ro`);
    expect(sarasDoc.volumes.some((v) => v.includes('secrets'))).toBe(false);
    const hub = (
      (await Effect.runPromise(rendering.core(cfg))) as {
        services: Record<string, { environment: Record<string, string> }>;
      }
    ).services['hub'];
    expect(hub?.environment['HUB_APPROVAL_KEY']).toBe(`/${render.HUB_APPROVAL_KEY}`);
    const before = readFileSync(hubKey, 'utf8');
    await Effect.runPromise(keys.approvalKeys(cfg, plan()));
    expect(readFileSync(hubKey, 'utf8')).toBe(before); // kept
  });

  test('the host agent gets its public keys and reads them in place; an agent that is gone keeps none', async () => {
    const withHost = { ...cfg, host_agent: { ...cfg.host_agent, enabled: true } };
    await Effect.runPromise(keys.approvalKeys(withHost, plan()));
    const pubs = `${tmp}/${render.APPROVERS_DIR}`;
    expect(readdirSync(`${pubs}/${HOST_AGENT_ID}`)).toContain('hub.pub');
    expect(environment(withHost, {})['AGENT_APPROVERS']).toBe(`${pubs}/${HOST_AGENT_ID}`);
    await Effect.runPromise(keys.approvalKeys({ ...cfg, agents: cfg.agents.filter((a) => a.id !== 'omar') }, plan()));
    expect(readdirSync(pubs).sort()).toEqual(['sara']); // omar's and the host agent's went
  });
});

describe('the gate', () => {
  type Services = Record<string, { volumes: string[]; environment: Record<string, string>; user: string }>;
  const gateOf = async () =>
    ((await Effect.runPromise(rendering.core(cfg))) as { services: Services }).services['gate'];

  test("reads each agent's Accounts key, read-only", async () => {
    const gate = await gateOf();
    expect(gate?.volumes).toContain(`${tmp}/${render.ACCOUNTS_KEYS_DIR}:${render.GATE_ACCOUNTS_KEYS}:ro`);
    expect(gate?.environment['GATE_ACCOUNTS_KEYS']).toBe(render.GATE_ACCOUNTS_KEYS);
  });

  test('runs as the group the keys are readable by', async () => {
    expect((await gateOf())?.user).toBe(`${render.GATE_UID}:${render.GATE_UID}`);
    expect(readFileSync(`${REPO_ROOT}/apps/backend/docker/gate.Dockerfile`, 'utf8')).toContain(
      `--uid ${render.GATE_UID} --gid ${render.GATE_UID}`,
    );
  });

  test("the next apply gives keys of another group back to the gate's; doctor names them until then", async () => {
    await Effect.runPromise(keys.accountsKeys(cfg, plan()));
    const dir = `${tmp}/${render.ACCOUNTS_KEYS_DIR}`;
    const { command } = doctorWith({ apply: { gateReadable: keys.gateReadable } });
    const ok = async (gid: number | null): Promise<Check | undefined> => {
      const c = new Checks();
      await Effect.runPromise(command.gateKeys(cfg, c, gid));
      return c.items[0];
    };
    expect((await ok(render.GATE_UID))?.ok).toBe(true);
    expect((await ok(999))?.message).toBe(
      `the gate runs as group 999, but the Accounts keys are group ${render.GATE_UID}'s`,
    );
    chownSync(`${dir}/sara.key`, 0, 999);
    chownSync(dir, 0, 999);
    expect((await ok(render.GATE_UID))?.message).toBe(
      `the gate can't read ${dir}, ${dir}/sara.key (not root:${render.GATE_UID} 0750/0640)`,
    );
    await Effect.runPromise(keys.accountsKeys(cfg, plan()));
    for (const p of [dir, `${dir}/sara.key`]) expect(statSync(p).gid).toBe(render.GATE_UID);
    expect((await ok(render.GATE_UID))?.ok).toBe(true);
  });
});
