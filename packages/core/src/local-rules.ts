// agentlab-local (apps/local), the hub's relay for it and the hub's "Connect your computer" sheet share the same levels,
// wording, relay paths and install command: they live here once, without Zod, so the web app can use them too.

export const LOCAL_REPO = 'Radwan-Albahrani/agentlab';
export const LOCAL_BIN = 'agentlab-local';
// a release of the CLI is tagged local-v<version>; its assets are the binaries, the install scripts, SHA256SUMS and
// attestations.jsonl (the build provenance)
export const LOCAL_TAG_PREFIX = 'local-v';
// the release the hub's command installs: the scripts and the binary both come from this tag, never from main. It
// moves with apps/local/package.json and the TAG line of both install scripts (a test holds the three together).
export const LOCAL_VERSION = '0.2.0';
export const LOCAL_TAG = `${LOCAL_TAG_PREFIX}${LOCAL_VERSION}`;

export const LOCAL_SYSTEMS = ['mac', 'windows', 'linux'] as const;
export type LocalSystem = (typeof LOCAL_SYSTEMS)[number];
export const SYSTEM_NAMES: Record<LocalSystem, string> = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };

export const LOCAL_LEVELS = ['files', 'terminal'] as const;
export type LocalLevel = (typeof LOCAL_LEVELS)[number];

export interface LevelWords {
  title: string;
  detail: string;
}

export const LEVELS: Record<LocalLevel, LevelWords> = {
  files: { title: 'Files only', detail: 'Only the folders you name' },
  terminal: { title: 'Files and terminal', detail: 'Runs commands as you' },
};

// What the terminal level means, said wherever it can be chosen.
export const TERMINAL_WARNING = {
  title: 'It acts as you',
  detail: 'What you can do, the agent can',
  more: 'Its folder and command limits don’t hold back the terminal, and a web page or issue it reads could steer it.',
} as const;

// Where the hub's connector names come from; the CLI suggests one from the computer's name.
export const CONNECTOR_NAME = /^[a-z][a-z0-9-]{1,30}$/;

export function connectorName(host: string): string {
  const name = host
    .toLowerCase()
    .replace(/\..*$/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 31)
    .replace(/-+$/, '');
  return CONNECTOR_NAME.test(name) ? name : 'my-computer';
}

const RAW = `https://raw.githubusercontent.com/${LOCAL_REPO}/${LOCAL_TAG}/apps/local`;
export const INSTALL_SH = `${RAW}/install.sh`;
export const INSTALL_PS1 = `${RAW}/install.ps1`;

// What the install command carries from the hub, each piece cut down to characters no shell treats specially.
export interface InstallArgs {
  hub: string; // the hub's public relay address, https://relay.example.com
  agent: string;
  code: string; // the one-time pairing code
}

const plain = (text: string) => text.replace(/[^\w.:/%-]/g, '');

// The one command that installs the CLI and does everything else: pairs, fetches its tunnel, runs in the background.
export function installCommand(system: LocalSystem, a: InstallArgs): string {
  const hub = plain(a.hub);
  const agent = plain(a.agent);
  const code = plain(a.code);
  if (system === 'windows') {
    // a line each (a backtick continues the command), so a narrow screen never breaks inside a flag
    return `& ([scriptblock]::Create((irm ${INSTALL_PS1}))) \`\n  -Hub ${hub} \`\n  -Agent ${agent} \`\n  -Code ${code}`;
  }
  return `curl -fsSL ${INSTALL_SH} | sh -s -- --hub ${hub} --agent ${agent} --code ${code}`;
}

// What the hub's relay serves, on its public host and nowhere else: the computer pairs once (a one-time code), then
// reports its quick-tunnel address and is relayed to by the agent's connector. The edge routes exactly these paths.
export const COMPUTER_ID = /^[0-9a-f]{16}$/;
export const PAIRING_CODE = /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;
export const RELAY_PATH_PATTERN = '^/local/(pair|[0-9a-f]{16}/(mcp|report|forget))$'; // the edge's PathRegexp too
export const RELAY_PATH = new RegExp(RELAY_PATH_PATTERN);
export const PAIR_PATH = '/local/pair';
export const mcpPath = (id: string) => `/local/${id}/mcp`;
export const reportPath = (id: string) => `/local/${id}/report`;
export const forgetPath = (id: string) => `/local/${id}/forget`;

// The only addresses the hub relays to: a Cloudflare quick tunnel.
export const QUICK_TUNNEL = /^https:\/\/[a-z0-9]+(-[a-z0-9]+)*\.trycloudflare\.com$/;
// a computer that has not reported for this long is offline (it reports every minute)
export const COMPUTER_STALE_MS = 180_000;
export const REPORT_EVERY_S = 60;
export const PAIRING_TTL_MS = 15 * 60_000; // how long a pairing code works
