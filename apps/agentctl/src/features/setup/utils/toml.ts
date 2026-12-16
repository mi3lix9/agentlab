// cluster.toml for setup's answers, and the summary shown before it is written.
import { DEFAULT_NETBIRD_URL, FIRST_PORT, HUB_PORT, PORT_STEP, REACH, TOOLS, type Answers } from './setup.ts';

const q = (v: unknown): string => JSON.stringify(v);

// json.dumps of a list: ["a", "b"].
const pyList = (items: string[]): string => `[${items.map((x) => q(x)).join(', ')}]`;

// cluster.toml for these answers: only what differs from the defaults.
export const tomlText = (a: Answers): string => {
  const lines = [
    '# Written by `agentctl setup`. Change anything, then run `agentctl apply`.',
    '',
    '[cluster]',
    `name = ${q(a.name)}`,
    `domain = ${q(a.domain ?? null)}`,
  ];
  if (a.hub_domain && a.reach !== 'me') lines.push(`hub_domain = ${q(a.hub_domain)}`);
  if (a.https) lines.push(`pair_domain = ${q(`{id}-t3.${a.zone ?? ''}`)}`);
  if (a.reach === 'me') {
    lines.push(`hub_domain = ${q(a.tailscale ? a.domain : 'agentlab-hub')}`);
    lines.push('publish_address = "0.0.0.0"          # the tools listen on these ports on your network');
  }
  if (a.deploy !== 'compose') lines.push(`deploy = ${q(a.deploy)}`);
  if (a.isolation !== 'sysbox') {
    lines.push(
      `isolation = ${q(a.isolation)}${a.isolation === 'unconfined' ? '   # Sysbox needs a regular Linux host' : ''}`,
    );
  }
  let mode =
    ({ me: a.tailscale ? 'tailscale' : 'none', tailnet: 'tailscale' } as Record<string, string>)[a.reach] ?? a.reach;
  if (mode === 'cloudflare') mode = 'cloudflare-access';
  lines.push('', '[auth]', `mode = ${q(mode)}`, `admins = [${q(a.admin ?? null)}]`);
  if (a.allow_domains?.length) lines.push(`allow_domains = ${pyList(a.allow_domains)}`);
  if (mode === 'tinyauth') lines.push('', '[auth.tinyauth]', `domain = ${q(a.tinyauth_domain ?? null)}`);
  if (mode === 'netbird') {
    lines.push('', '[auth.netbird]', `address = ${q(a.netbird_address ?? '')}   # this machine on the NetBird network`);
    if (a.netbird_url && a.netbird_url !== DEFAULT_NETBIRD_URL) lines.push(`management_url = ${q(a.netbird_url)}`);
    if (a.netbird_users_group) lines.push(`users_group = ${q(a.netbird_users_group)}`);
    lines.push(
      '# pin each person to their NetBird user (agentctl doctor prints the lines):',
      '# [auth.netbird.users]',
      '# "sara@example.com" = "<NetBird user id>"',
    );
  }
  if (mode === 'cloudflare-access') {
    const note = a.network === 'private' ? '   # only through the Cloudflare One client' : '';
    lines.push('', '[auth.cloudflare]', `network = ${q(a.network)}${note}`);
    if (a.https) lines.push("https = true                       # a Let's Encrypt certificate; nothing on devices");
  }
  if (a.storage !== 'shared') lines.push('', '[storage]', `mode = ${q(a.storage)}`);
  if (a.android) lines.push('', '[android]', 'enabled = true');
  if (a.ios) lines.push('', '[ios]', 'enabled = true');
  if (a.reach === 'me') {
    lines.push(
      '',
      '[hub]',
      `publish = ${HUB_PORT}                       # the dashboard: http://${a.domain}:${HUB_PORT}`,
    );
  }
  a.agents.forEach(([email, id], n) => {
    lines.push('', '[[agents]]', `id = ${q(id)}`, `owner = ${q(email)}`);
    if (a.reach === 'me') {
      const base = FIRST_PORT + n * PORT_STEP;
      lines.push('[agents.publish]');
      TOOLS.forEach((tool, i) => lines.push(`${tool} = ${base + i}`));
    }
  });
  return `${lines.join('\n')}\n`;
};

export const summary = (a: Answers): string[] => {
  const people = [...new Set(a.agents.map(([e]) => e))].sort();
  return [
    `reach: ${REACH[a.reach]}`,
    `address: ${a.domain}${a.hub_domain && a.reach !== 'me' ? `, dashboard ${a.hub_domain}` : ''}`,
    `agents: ${a.agents.map(([, id]) => id).join(', ')} for ${people.join(', ')}`,
    `storage: ${a.storage}; Android: ${a.android ? 'yes' : 'no'}; iOS: ${a.ios ? 'yes' : 'no'}; isolation: ${a.isolation}`,
  ];
};
