// `agentctl apply`: idempotent; every step reads current state and changes only what differs.
import { HUB_KEY_FILE } from '@agentlab/contracts/hub-companion';
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withAgentFolder } from './agentfolder.ts';
import * as cloudflare from './cloudflare.ts';
import {
  persistSeeds,
  privateHttps,
  privateNetwork,
  type AgentCfg,
  type Cluster,
  type CompanionApp,
  type CompanionCfg,
} from './config.ts';
import * as convert from './convert.ts';
import * as deploy from './deploy.ts';
import * as disks from './disks.ts';
import * as earlyoom from './earlyoom.ts';
import * as health from './health.ts';
import * as hostagent from './hostagent.ts';
import * as hostsfile from './hostsfile.ts';
import * as images from './images.ts';
import * as install from './install.ts';
import * as render from './render.ts';
import * as rollout from './rollout.ts';
import * as safeguards from './safeguards.ts';
import * as template from './template.ts';
import {
  AGENT_UID,
  chown,
  differs,
  Failed,
  exists,
  isDir,
  isObject,
  needRoot,
  Plan,
  readText,
  REPO,
  run,
  say,
  stamp,
  warn,
  writeAtomic,
  writeIfChanged,
} from './util.ts';
import * as wslhost from './wslhost.ts';

export const FIREWALL_UNIT = 'agentlab-firewall.service';

// What `agentctl apply` reports.
export interface Applied {
  changed_files: string[];
  companion_templates: Record<string, template.Result>;
  conversions: convert.Launch[]; // the btrfs conversions launched, each with whether it came up
}

// One line of an agent's ~/.agentlab/companions.json.
export interface CompanionEntry {
  name: string;
  display_name: string;
  apps: CompanionApp[];
}

export async function folders(cfg: Cluster, plan: Plan): Promise<void> {
  const data = cfg.data;
  // hub/data holds phone-push keys: root only.
  const priv = [
    `${data}/secrets`,
    `${data}/secrets/agents`,
    `${data}/secrets/companions`,
    `${data}/backups`,
    `${data}/hub/data`,
  ];
  const shared = [
    `${data}/disks`,
    `${data}/shared`,
    `${data}/rendered`,
    `${data}/hub`,
    `${data}/hub/watch`,
    `${data}/hub/watch/requests`,
    `${data}/companions`,
    `${data}/queues`,
  ];
  if (cfg.storage.mode === 'per-person') shared.push(`${data}/people`);
  else if (!cfg.storage.pool_size) shared.push(`${data}/agents`);
  if (cfg.auth.ingress === 'public' || privateHttps(cfg)) priv.push(`${data}/edge-acme`);
  for (const path of [...priv, ...shared]) {
    if (isDir(path)) continue;
    const mode = priv.includes(path) ? 0o700 : 0o755;
    await plan.do(`create ${path}`, null, () => mkdirSync(path, { recursive: true, mode }));
  }
}

// Create path and missing parents owned by the agent user (else Docker creates them as root).
export function owned(path: string, mode = 0o755, uid = AGENT_UID): void {
  const missing: string[] = [];
  let p = path;
  while (!exists(p)) {
    missing.push(p);
    p = dirname(p);
  }
  for (const m of missing.reverse()) {
    mkdirSync(m, mode);
    chown(m, uid);
  }
}

function secretFile(path: string, text: string, owner?: number): void {
  writeAtomic(path, text, 0o600, owner === undefined ? undefined : { uid: owner, gid: owner });
}

function read(path: string): string {
  return (readText(path) ?? '').trim();
}

function token(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

export async function agentFiles(cfg: Cluster, a: AgentCfg, plan: Plan): Promise<void> {
  const env = `${cfg.data}/secrets/agents/${a.id}.env`;
  if (!exists(env))
    await plan.do(`create ${env} (the agent's extra environment, empty)`, null, () => {
      secretFile(env, '');
    });
  const userdata = `${a.path}/home/.t3/userdata`; // must exist before deploy, or Docker creates it as root
  if (!isDir(userdata))
    await plan.do(`create ${userdata}`, null, () => {
      owned(userdata);
    });
  for (const folder of disks.NOCOW.map((sub) => `${a.path}/${sub}`)) {
    if (disks.wantsNocow(folder))
      await plan.do(`turn off copy-on-write for ${folder} (busy databases)`, null, () => {
        disks.nocow(folder);
      });
  }
  const folder = render.filesData(cfg, a);
  const text = render.filesConfig();
  if (differs(`${folder}/config.yaml`, text)) {
    await plan.do(`write the file manager config for ${a.id}`, null, () => {
      owned(folder);
      secretFile(`${folder}/config.yaml`, text, AGENT_UID);
    });
  }
}

// A stack's queue folder: its socket and append-only files, owned by the uid its Valkey runs as, private to it.
export async function queueFolders(cfg: Cluster, plan: Plan): Promise<void> {
  for (const [name, uid] of render.queues(cfg)) {
    const path = render.queueDir(cfg, name);
    let ok = false;
    try {
      const st = statSync(path);
      ok = st.isDirectory() && st.uid === uid && (st.mode & 0o777) === 0o700;
    } catch {
      ok = false;
    }
    if (ok) continue;
    await plan.do(`create the ${name} queue's folder ${path}`, null, () => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chown(path, uid);
      chmodSync(path, 0o700);
    });
  }
}

// Docket's own folders (its database, its secrets: 0700, its uid) and each agent's link key, the same random key in
// <data>/secrets/docket/links/<id>.key (the service's) and the agent's ~/.config/agent/docket-link-key (0600 both).
export async function docketFiles(cfg: Cluster, plan: Plan): Promise<void> {
  const data = `${cfg.data}/docket`;
  const secrets = `${cfg.data}/${render.DOCKET_SECRETS_DIR}`;
  for (const path of [data, secrets, `${secrets}/links`, `${secrets}/linear`]) {
    if (isDir(path)) continue;
    await plan.do(`create ${path}`, null, () => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chown(path, render.DOCKET_UID);
      chmodSync(path, 0o700);
    });
  }
  for (const a of cfg.agents) {
    const mine = `${secrets}/links/${a.id}.key`;
    const home = `${a.path}/home`;
    const theirs = linkKeyOf(home);
    if (read(mine) && read(mine) === theirs) continue;
    await plan.do(`create the Docket link key of agent ${a.id}`, null, () => {
      const key = read(mine) || theirs || token(32);
      secretFile(mine, `${key}\n`, render.DOCKET_UID);
      writeLinkKey(home, key);
    });
  }
  const links = `${secrets}/links`;
  const ids = new Set(cfg.agents.map((a) => a.id));
  for (const name of isDir(links) ? readdirSync(links) : []) {
    // a removed agent's key: the service may never dial it again
    if (name.endsWith('.key') && !ids.has(name.slice(0, -4)))
      await plan.do(`remove the Docket link key of ${name.slice(0, -4)}`, null, () => {
        unlinkSync(join(links, name));
      });
  }
  // the service checks the gate's proofs itself: a copy of the session key it can read (the gate's is its uid's only)
  const gateKey = cloudflare.gateSecret(cfg, 'key');
  const copy = `${secrets}/${render.DOCKET_GATE_KEY}`;
  if (gateKey && read(copy) !== gateKey)
    await plan.do("copy the gate's session key for Docket", null, () => {
      secretFile(copy, gateKey, render.DOCKET_UID);
    });
}

// The agent's copy of its Docket link key, read without following the agent's links; '' when it has none.
function linkKeyOf(home: string): string {
  if (!isDir(home)) return '';
  try {
    return withAgentFolder(home, dirname(render.DOCKET_LINK_KEY), false, (f) =>
      (f.read('docket-link-key') ?? '').trim(),
    );
  } catch {
    return '';
  }
}

function writeLinkKey(home: string, key: string): void {
  if (!isDir(home)) owned(home);
  withAgentFolder(home, dirname(render.DOCKET_LINK_KEY), true, (f) => {
    f.write('docket-link-key', `${key}\n`, AGENT_UID, 0o600);
  });
}

export async function coreFiles(cfg: Cluster, plan: Plan): Promise<void> {
  if (cfg.auth.mode === 'tinyauth') {
    const path = `${cfg.data}/secrets/tinyauth-secret.txt`;
    if (!exists(path))
      await plan.do('create the tinyauth session secret', null, () => {
        secretFile(path, token(16));
      });
  }
  if (privateNetwork(cfg)) await tunnelTokenCopy(cfg, plan);
  if (cfg.auth.mode !== 'none' && !cloudflare.gateSecret(cfg, 'key')) {
    // before the core deploys: without it the hub lets nobody in; rotating it signs everyone out
    await plan.do("create the gate's session key", null, () => cloudflare.saveGateSecret(cfg, 'key', token(32)));
  }
}

// Copy of the root-only tunnel token readable by cloudflared's uid.
export async function tunnelTokenCopy(
  cfg: Cluster,
  plan: Plan,
  from = 'secrets/cloudflare-tunnel.token',
  dir = render.TUNNEL_TOKEN_DIR,
): Promise<void> {
  const src = `${cfg.data}/${from}`;
  const folder = `${cfg.data}/${dir}`;
  const dst = `${folder}/token`;
  const tokenText = readText(src);
  if (tokenText === undefined) return;
  const value = tokenText.trim();
  try {
    if (readText(dst) === value && statSync(dst).uid === render.CLOUDFLARED_UID) return;
  } catch {
    // not there yet
  }
  const which = dir === render.TUNNEL_TOKEN_DIR ? 'the tunnel container' : `${dir.split('/').at(-1) ?? dir}`;
  await plan.do(`give ${which} its copy of the tunnel token`, null, () => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeIfChanged(dst, value, 0o400);
    for (const [path, mode] of [
      [dst, 0o400],
      [folder, 0o500],
    ] as const) {
      chown(path, render.CLOUDFLARED_UID);
      chmodSync(path, mode);
    }
  });
}

// [public]: its tunnel, ingress and DNS (once; a Cloudflare refusal is a warning, never a stopped apply), then the
// token copy cloudflared-public reads. Before the core deploys, so the container starts with its token.
export async function publicTunnel(cfg: Cluster, plan: Plan): Promise<void> {
  if (!cfg.public.enabled) return;
  try {
    await cloudflare.syncPublic(cfg, plan);
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`public URLs not set up: ${error.message}`);
  }
  await tunnelTokenCopy(cfg, plan, cloudflare.PUBLIC_TOKEN, render.PUBLIC_TOKEN_DIR);
}

export function upstreamRef(): string {
  const [rc, out] = run(['git', '-C', REPO, 'remote', 'get-url', 'origin'], { check: false });
  return rc === 0 && out.trim() ? out.trim() : REPO;
}

// Seed the agent's companion checkout from the template once; later template changes arrive via template.ts.
export function seedCompanion(cfg: Cluster, comp: CompanionCfg): void {
  const dst = render.companionCheckout(cfg, comp);
  template.writeTemplate(dst);
  const git = ['git', '-C', dst, '-c', 'user.name=agentlab', '-c', 'user.email=agentlab@localhost'];
  for (const cmd of [
    ['init', '-q', '-b', 'main'],
    ['add', '-A'],
    ['commit', '-q', '-m', `from agentlab ${template.version()}`],
    ['branch', 'template'],
    ['remote', 'add', 'upstream', upstreamRef()],
  ]) {
    run([...git, ...cmd]);
  }
  run(['chown', '-R', `${AGENT_UID}:${AGENT_UID}`, dst]);
}

export async function companionFiles(cfg: Cluster, comp: CompanionCfg, plan: Plan): Promise<void> {
  const { data } = cfg;
  const { name } = comp;
  const a = render.agentOf(cfg, comp);
  const home = a.path;
  for (const path of [
    `${data}/companions/${name}`,
    `${home}/home/.t3/userdata`,
    `${home}/workspace/.companion`,
    `${home}/home/.config/agent`,
    `${home}/workspace/companions`,
    `${data}/secrets/companions/${name}`,
    render.autoReplyKeyDir(cfg, name),
  ]) {
    if (!isDir(path))
      await plan.do(`create ${path}`, null, () => {
        owned(path, path.includes('/secrets/') ? 0o700 : 0o755);
      });
  }
  const checkout = render.companionCheckout(cfg, comp);
  if (!exists(checkout)) {
    await plan.do(`seed ${checkout} from the companion template (once; the agent owns it after)`, null, () => {
      seedCompanion(cfg, comp);
    });
  }
  const mine = `${data}/secrets/companions/${name}/agent-key.txt`;
  const theirs = `${home}/home/.config/agent/bridge-key`;
  if (!exists(mine) || !exists(theirs)) {
    await plan.do(`create the bridge key shared by ${name} and agent ${a.id}`, null, () => {
      const key = read(mine) || read(theirs) || token(32);
      secretFile(mine, key, AGENT_UID);
      secretFile(theirs, key, AGENT_UID);
    });
  }
  const hubKey = `${data}/secrets/companions/${name}/${HUB_KEY_FILE}`;
  if (!exists(hubKey)) {
    await plan.do(`create the key the hub calls ${name}'s API with`, null, () => {
      secretFile(hubKey, token(32), AGENT_UID);
    });
  }
  await autoReplyKeyCopy(cfg, comp, plan);
  if (comp.apps.includes('whatsapp')) await whatsappFiles(cfg, comp, plan);
}

// The companion's copy of the root-only auto-reply key, readable by its uid; removed when the key is.
export async function autoReplyKeyCopy(cfg: Cluster, comp: CompanionCfg, plan: Plan): Promise<void> {
  const dst = `${render.autoReplyKeyDir(cfg, comp.name)}/${render.AUTO_REPLY_KEY_NAME}`;
  const value = readText(cfg.auto_reply.key_file)?.trim();
  if (!value) {
    if (exists(dst))
      await plan.do(`remove ${comp.name}'s copy of the auto-reply key (the key is gone)`, null, () => {
        unlinkSync(dst);
      });
    return;
  }
  try {
    if (readText(dst) === value && statSync(dst).uid === AGENT_UID) return;
  } catch {
    // not there yet
  }
  await plan.do(`give ${comp.name} its copy of the auto-reply key`, null, () => {
    writeIfChanged(dst, value, 0o400);
    chown(dst, AGENT_UID);
    chmodSync(dst, 0o400);
  });
}

// A WhatsApp companion's bridge: its session folder (the linked account's keys, root-only parent, never in the folder
// the hub mounts) and its keys file, written once.
export async function whatsappFiles(cfg: Cluster, comp: CompanionCfg, plan: Plan): Promise<void> {
  const session = render.whatsappData(cfg, comp);
  if (!isDir(session)) {
    await plan.do(`create ${session}`, null, () => {
      mkdirSync(dirname(session), { recursive: true, mode: 0o700 });
      mkdirSync(session, 0o700);
      chown(session, render.GOWA_UID);
    });
  }
  const keys = render.whatsappSecret(cfg, comp);
  if (!exists(keys)) {
    const text = `APP_BASIC_AUTH=companion:${token(16)}\nWHATSAPP_WEBHOOK_SECRET=${token(32)}\n`;
    await plan.do(`create ${comp.name}'s WhatsApp bridge keys`, null, () => {
      secretFile(keys, text, AGENT_UID);
    });
  }
}

export function companionList(cfg: Cluster, a: AgentCfg): CompanionEntry[] {
  return cfg.companions
    .filter((c) => c.agent === a.id)
    .map((c) => ({ name: c.name, display_name: c.display_name, apps: c.apps }));
}

// ~/.agentlab/companions.json in each agent, read by the in-container `companion` command.
export async function companionLists(cfg: Cluster, plan: Plan): Promise<void> {
  for (const a of cfg.agents) {
    const home = `${a.path}/home`;
    const text = `${JSON.stringify(companionList(cfg, a), null, 1)}\n`;
    if (!isDir(home)) continue;
    try {
      if (withAgentFolder(home, '.agentlab', false, (f) => f.read('companions.json')) === text) continue;
    } catch {
      // no folder yet: written below
    }
    await plan.do(`update the companion list of ${a.id}`, null, () => {
      withAgentFolder(home, '.agentlab', true, (f) => {
        f.write('companions.json', text);
      });
    });
  }
}

export const SIGN_INS: [string, string][] = [
  ['.claude', '.credentials.json'],
  ['.codex', 'auth.json'],
];

// Whether this home has a Claude Code or Codex login (~/.claude.json counts only with oauthAccount).
export function signedIn(home: string): boolean {
  for (const [folder, name] of SIGN_INS) {
    try {
      if (withAgentFolder(home, folder, false, (f) => f.read(name)) !== null) return true;
    } catch {
      // no such folder
    }
  }
  const text = withAgentFolder(home, '', false, (f) => f.read('.claude.json', 16 * 2 ** 20));
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    return isObject(parsed) && Boolean(parsed['oauthAccount']);
  } catch {
    return false;
  }
}

// Mark an agent with existing AI sign-ins as onboarded; false when there is nothing to adopt.
export async function adopt(a: AgentCfg, plan: Plan): Promise<boolean> {
  const home = `${a.path}/home`;
  if (!isDir(home) || !signedIn(home)) return false;
  try {
    if (withAgentFolder(home, '.config/agent', false, (f) => f.exists('onboarded'))) return false;
  } catch {
    // no folder yet
  }
  await plan.do(`mark ${a.id} onboarded (it already has AI sign-ins)`, null, () => {
    withAgentFolder(home, '.config/agent', true, (f) => {
      f.write('onboarded', `${JSON.stringify({ at: stamp(true), by: 'agentctl adopt' })}\n`);
    });
  });
  return true;
}

export async function writeRendered(cfg: Cluster, plan: Plan): Promise<string[]> {
  const changed: string[] = [];
  for (const [rel, text] of render.allFiles(cfg)) {
    const path = join(cfg.data, 'rendered', rel);
    if (!differs(path, text)) continue;
    changed.push(rel);
    await plan.do(`write rendered/${rel}`, null, () => writeIfChanged(path, text));
  }
  return changed;
}

export async function firewall(changed: string[], plan: Plan): Promise<void> {
  if (!changed.includes('firewall/agentlab.nft')) return;
  if (run(['systemctl', 'is-enabled', FIREWALL_UNIT], { check: false })[0] === 0) {
    await plan.do('load the firewall rules', ['systemctl', 'restart', FIREWALL_UNIT]);
  } else {
    warn(`${FIREWALL_UNIT} is not installed: agents are not firewalled until \`agentctl install\` runs`);
  }
}

export const HOST_SERVICES = ['agentlab-watch.service', 'agentlab-throttle.service'];

// When the host programs' code last changed: the newest source of apps/host and the packages it runs on.
export function codeChangedAt(folders: string[] = [join(REPO, 'apps', 'host'), join(REPO, 'packages')]): number {
  let newest = 0;
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === 'node_modules' || n === 'test' || n.endsWith('.test.ts')) continue;
      const p = join(dir, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (n.endsWith('.ts')) newest = Math.max(newest, st.mtimeMs / 1000);
    }
  };
  for (const f of folders) walk(f);
  return newest;
}

// When the unit last started (epoch), or null when it isn't running.
export function startedAt(unit: string): number | null {
  if (run(['systemctl', 'is-active', '-q', unit], { check: false })[0] !== 0) return null;
  const [rc, out] = run(['systemctl', 'show', '--timestamp=unix', '-p', 'ActiveEnterTimestamp', '--value', unit], {
    check: false,
  });
  return rc === 0 && out.trim().startsWith('@') ? Number(out.trim().slice(1)) : null;
}

// When the launcher switched `current` to the release this code runs from (git archive gives every file the commit's
// time, so file times can't tell a switch); null when this isn't the current release, e.g. a development checkout.
export function releaseSwitchedAt(release: string = install.RELEASE, repo: string = REPO): number | null {
  try {
    if (realpathSync(release) !== realpathSync(repo)) return null;
    return lstatSync(release).mtimeMs / 1000;
  } catch {
    return null;
  }
}

// Restart the watcher/throttle if they started before their code last changed.
export async function hostServices(
  plan: Plan,
  changed: number = releaseSwitchedAt() ?? codeChangedAt(),
): Promise<void> {
  for (const unit of HOST_SERVICES) {
    const since = startedAt(unit);
    if (since !== null && since < changed)
      await plan.do(`restart ${unit} onto its new code`, ['systemctl', 'restart', unit]);
  }
}

// The next HTTPS step; a known gap (the sign-in app deleted by hand) is a warning, HTTPS stays and apply carries on.
export async function finishHttps(cfg: Cluster, plan: Plan): Promise<void> {
  try {
    await cloudflare.finishHttps(cfg, plan);
  } catch (error) {
    if (!(error instanceof cloudflare.HttpsNotReady)) throw error;
    warn(`HTTPS is not ready: ${error.message}`);
  }
}

export async function apply(
  cfg: Cluster,
  configPath: string,
  dry = false,
  stack: string | null = null,
  build = false,
  only: ReadonlySet<string> | null = null,
  force = false,
): Promise<Applied> {
  const plan = new Plan(dry);
  if (!dry) needRoot('agentctl apply');
  say(`${dry ? 'Dry run: ' : ''}${cfg.name}: ${cfg.agents.length} agents, deploy via ${cfg.deploy}`);
  const access = cfg.auth.cloudflare;
  if (cfg.auth.mode === 'cloudflare-access' && !(access.team && access.audience)) {
    warn('Cloudflare Access is not set up yet, so the gate lets nobody in: run agentctl cloudflare setup');
  }
  const first = !exists(join(cfg.data, 'rendered', 'cluster.json'));
  const existing = first ? cfg.agents.filter((a) => isDir(`${a.path}/home`)) : [];
  await install.basePackages(plan); // before the disks: a conversion needs btrfs-progs
  await earlyoom.ensure(plan, install.aptInstall);
  await safeguards.ensure(cfg, plan, wslhost.isWsl());
  await folders(cfg, plan);
  if (!dry && cfg.seed.length) persistSeeds(cfg);
  const conversions: convert.Launch[] = [];
  // in the background: it stops nothing until its agents are idle
  for (const u of await disks.ensure(cfg, plan)) {
    const launched = await convert.start(cfg, u, plan, configPath);
    if (launched) conversions.push(launched);
  }
  for (const a of cfg.agents) await agentFiles(cfg, a, plan);
  await coreFiles(cfg, plan);
  if (only === null) await publicTunnel(cfg, plan);
  await queueFolders(cfg, plan);
  await docketFiles(cfg, plan);
  for (const comp of cfg.companions) await companionFiles(cfg, comp, plan);
  await deploy.ensureNetworks(cfg, plan);
  const files = render.allFiles(cfg);
  const changed = await writeRendered(cfg, plan);
  await firewall(changed, plan);
  install.units(cfg, configPath, plan);
  await hostServices(plan);
  await hostagent.ensure(cfg, plan);
  await hostsfile.ensure([], plan);
  await wslhost.ensure(cfg, plan);
  await images.ensure(cfg, plan, build);
  for (const [name, [kind, key]] of render.stacks(cfg)) {
    if (only && !only.has(name)) continue;
    if (dry) {
      const why = deploy.whyDeploy(
        cfg,
        name,
        files.get(`compose/${name}/docker-compose.yml`) ?? '',
        force || name === stack,
      );
      if (why.kind === 'busy') say(`  ${why.skip()}`);
      if (why.deploys()) await plan.do(`deploy ${name}${why.note()}`);
      continue;
    }
    await rollout.deployStack(cfg, name, kind, key, plan, force || name === stack);
  }
  await companionLists(cfg, plan);
  for (const a of existing) await adopt(a, plan);
  await deploy.revive(cfg, plan, only ?? undefined);
  await deploy.connect(cfg, plan);
  await deploy.isolate(cfg, plan);
  let templates: Record<string, template.Result> = {};
  if (only === null) {
    await cloudflare.syncPeople(cfg, plan);
    await finishHttps(cfg, plan);
    deploy.orphans(cfg);
    templates = await template.updateAll(cfg, plan);
  }
  if (!dry && !changed.length) say('  rendered files unchanged');
  if (!dry && only === null) await health.waitReady(cfg);
  return { changed_files: changed, companion_templates: templates, conversions };
}
