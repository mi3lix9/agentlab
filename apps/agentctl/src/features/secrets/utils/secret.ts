// `agentctl secret set <name>`: the secrets this cluster uses and where each one lives.
import { companionKeys } from '@agentlab/platform/cluster';
import type { Cluster } from '@/core/config.ts';

export interface SecretRow {
  name: string;
  about: string;
  set: boolean;
}

const COMPANION = /^companion\/([^/]+)\/([^/]+)$/; // a hint's parts: whether the companion and the file exist

// {name: [what it is, file]} for the secrets this cluster uses.
export function known(cfg: Cluster): Map<string, [string, string]> {
  const data = cfg.data;
  const out = new Map<string, [string, string]>([
    ['cloudflare-api', ['the Cloudflare API token', cfg.cloudflare.api_token_file]],
    ['coolify', ['the Coolify API token', cfg.coolify.token_file]],
    [
      'tailscale-authkey',
      ['a Tailscale auth key (signs this machine in without opening a browser)', `${data}/secrets/tailscale-authkey`],
    ],
    [
      'netbird-token',
      [
        "a NetBird API token: a service user's with the Auditor role (the gate reads peers and users with it)",
        `${data}/secrets/netbird-token`,
      ],
    ],
    [
      'netbird-setup-key',
      ['a NetBird setup key (signs this machine in without opening a browser)', `${data}/secrets/netbird-setup-key`],
    ],
    ['tinyauth-google-id', ["the Google OAuth client's id (tinyauth)", cfg.tinyauth.google_client_id_file]],
    ['tinyauth-google-secret', ["the Google OAuth client's secret (tinyauth)", cfg.tinyauth.google_client_secret_file]],
  ]);
  for (const c of cfg.companions) {
    for (const key of companionKeys()) {
      out.set(`companion/${c.name}/${key}`, [
        `${c.display_name}'s ${key}`,
        `${data}/secrets/companions/${c.name}/${key}`,
      ]);
    }
  }
  return out;
}

// Why `name` is no secret of this cluster, and what is.
export function unknownMessage(cfg: Cluster, name: string, secrets: Map<string, [string, string]>): string {
  const m = COMPANION.exec(name);
  const comp = m ? cfg.companions.find((c) => c.name === m[1]) : undefined;
  let hint: string;
  if (m && !comp) hint = `no companion '${m[1] ?? ''}'`;
  else if (m)
    hint = `${m[2] ?? ''} is not a secret of a companion (${companionKeys().join(', ')}; a chat app's are its channel's)`;
  else
    hint = `known: ${[...secrets.keys()].filter((n) => !n.startsWith('companion/')).join(', ')}, companion/<name>/<file>`;
  return `unknown secret '${name}': ${hint}`;
}
