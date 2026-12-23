// Who this agent is and where its files are, read once from the environment (tests build their own).
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface AgentEnv {
  agentId: string;
  owner: string;
  home: string;
  domain: string; // AGENTLAB_DOMAIN: the agent's own address, when it has one
  hubUrl: string; // AGENTLAB_HUB_URL: where people open the hub ('' unknown)
  scheme: string; // AGENTLAB_SCHEME: 'https', or 'http' where the tunnel is the encryption (NetBird)
  agentsPort: string; // AGENTLAB_AGENTS_PORT: the port of `domain` when it is not the scheme's own
  pairHost: string; // the T3 app's own address for this agent (pair_domain)
  authMode: string;
  published: string; // "t3=7101,accounts=7102,..." when the tools are published on host ports
  publishedHub: string;
  codexHome: string;
  t3Url: string; // T3's server, which only this app calls
  t3Mcp: string; // T3's own MCP endpoint
  // The host agent (agentctl's host_agent) runs this app on the host, with its own folders and supervisord.
  workspace: string;
  supervisorConf: string;
  bind: string; // the address :8790 listens on
  codebaseMemory: string; // the code index's binary: the image's, or the one agentctl installs for the host agent
  // its indexes and settings: in the agent's home, or a folder root owns for the host agent (agentctl's CBM_CACHE_DIR)
  codeIndexCache: string;
  // The public keys whose signatures approve a watch's call, merge or undo (hub.pub, chat.pub), mounted read-only
  // from the host: nothing in the agent's container can write them or holds their private keys.
  approvers: string;
}

export function agentEnv(env: NodeJS.ProcessEnv = process.env): AgentEnv {
  const home = env['HOME'] ?? homedir();
  const t3Url = env['AGENT_T3_URL'] || 'http://127.0.0.1:3773';
  return {
    agentId: env['AGENT_ID'] ?? 'agent',
    owner: env['AGENT_OWNER'] ?? '',
    home,
    domain: env['AGENTLAB_DOMAIN'] ?? '',
    hubUrl: env['AGENTLAB_HUB_URL'] ?? '',
    scheme: env['AGENTLAB_SCHEME'] === 'http' ? 'http' : 'https',
    agentsPort: env['AGENTLAB_AGENTS_PORT'] ?? '',
    pairHost: env['AGENTLAB_PAIR_HOST'] ?? '',
    authMode: env['AGENTLAB_AUTH_MODE'] ?? '',
    published: env['AGENTLAB_PUBLISHED'] ?? '',
    publishedHub: env['AGENTLAB_PUBLISHED_HUB'] ?? '',
    codexHome: env['CODEX_HOME'] || join(home, '.codex'),
    t3Url,
    t3Mcp: `${t3Url}/mcp`,
    workspace: env['AGENT_WORKSPACE'] || '/workspace',
    supervisorConf: env['AGENT_SUPERVISOR_CONF'] || '/etc/agent-supervisord.conf',
    bind: env['ACCOUNTS_BIND'] || '0.0.0.0',
    approvers: env['AGENT_APPROVERS'] || '/etc/agentlab-approvers',
    codebaseMemory: env['AGENT_CODEBASE_MEMORY'] || '/usr/local/bin/codebase-memory-mcp',
    codeIndexCache: env['CBM_CACHE_DIR'] || join(home, '.cache', 'codebase-memory-mcp'),
  };
}

export interface Paths {
  config: string; // ~/.config/agent: the owner's settings and the agent's keys
  envFile: string;
  accountsKey: string; // the hub's and the gate's: every route but the companions' bridge, health and the Docket link
  bridgeKeys: string; // each companion's own key, <name>.key
  docketLinkKey: string;
  docketMcpKey: string;
  settings: string; // code_mode, code_index and the agent's own chats' Docket tools
  companions: string;
  liveCompanions: string; // the host's list of this agent's companion bots
  bridgedSeed: string; // the host's list of the chats each bot started before bridged_threads, read once
  onboarded: string;
  mcpStore: string;
  mcpAuth: string;
  mcpRemote: string;
  mcpRemoteClient: string;
  connectorHeaders: string; // the release's script that prints a connector's Authorization header
  codexConfig: string;
  codexAuth: string;
  claudeSettings: string;
  claudeCredentials: string;
  t3Home: string;
  t3Settings: string;
  t3Secrets: string;
  t3Db: string;
  teamclaude: string;
  state: string; // ~/.local/state/agent/accounts: runs.db, hand-over files, migrations
  runsDb: string;
  handoff: string;
  oldNudges: string; // the Python resumer's record, read once by the migration
  // the Python Docket's files the migration reads its companion parts from (they stay where they are)
  oldDocketDb: string;
  oldDocketSettings: string;
  oldPersonas: string;
  codeMode: string;
  codeIndex: string; // what the code index job last indexed in each repository
  codeIndexPause: string; // why no index build runs (a program that could not start), until the setup changes
  throttleStatus: string;
  t3Update: string;
  t3Connect: string; // whether T3 Connect is on and how many of its devices were revoked (the image's agent-t3-connect writes it)
  tools: string; // the tools updater's state: versions, and the releases it held back
  ghWired: string;
  flash: string;
  modelSettings: string; // the owner's model settings (models feature)
  modelTiers: string; // the tiers the agent's instructions were written from (agent-config reads it)
}

export function pathsOf(home: string, codexHome = join(home, '.codex')): Paths {
  const config = join(home, '.config', 'agent');
  const state = join(home, '.local', 'state', 'agent', 'accounts');
  const t3Home = join(home, '.t3');
  return {
    config,
    envFile: join(config, 'env'),
    accountsKey: join(config, 'accounts-key'),
    bridgeKeys: join(config, 'bridge-keys'),
    docketLinkKey: join(config, 'docket-link-key'),
    docketMcpKey: join(config, 'docket-mcp-key'),
    settings: join(config, 'settings.json'),
    companions: join(config, 'companions.json'),
    liveCompanions: join(home, '.agentlab', 'companions.json'),
    bridgedSeed: join(home, '.agentlab', 'bridged-threads.json'),
    onboarded: join(config, 'onboarded'),
    mcpStore: join(config, 'mcp.json'),
    mcpAuth: join(home, '.mcp-auth'),
    mcpRemote: join(home, '.bun', 'bin', 'mcp-remote'),
    mcpRemoteClient: join(home, '.bun', 'bin', 'mcp-remote-client'),
    connectorHeaders: '/opt/agentlab/releases/current/image/connector-headers',
    codexConfig: join(codexHome, 'config.toml'),
    codexAuth: join(codexHome, 'auth.json'),
    claudeSettings: join(home, '.claude', 'settings.json'),
    claudeCredentials: join(home, '.claude', '.credentials.json'),
    t3Home,
    t3Settings: join(t3Home, 'userdata', 'settings.json'),
    t3Secrets: join(t3Home, 'userdata', 'secrets'),
    t3Db: join(t3Home, 'userdata', 'statev2.sqlite'),
    teamclaude: join(home, '.config', 'teamclaude.json'),
    state,
    runsDb: join(state, 'runs.db'),
    handoff: join(state, 'handoff'),
    oldNudges: join(home, '.local', 'state', 'agent', 'nudges.json'),
    oldDocketDb: join(home, '.local', 'state', 'agent', 'docket', 'docket.db'),
    oldDocketSettings: join(config, 'docket.json'),
    oldPersonas: join(config, 'docket-personas.json'),
    codeMode: join(config, 'code-mode'),
    codeIndex: join(state, 'code-index.json'),
    codeIndexPause: join(state, 'code-index-pause.json'),
    throttleStatus: join(home, '.local', 'state', 'agent-throttle', 'status.json'),
    t3Update: join(config, 't3-update.json'),
    t3Connect: join(config, 't3-connect.json'),
    tools: join(config, 'tools.json'),
    ghWired: '/tmp/gh-post-done',
    flash: '/tmp/accounts-flash',
    modelSettings: join(state, 'model-settings.json'),
    modelTiers: join(config, 'model-tiers.json'),
  };
}
