// What `agentctl setup` is given, asks and returns, and the choices it offers.
import type { Effect } from 'effect';
import type { Cluster } from '@/core/config.ts';
import type { Fails } from '@/core/utils/calling.ts';

export type TextKey =
  | 'admin'
  | 'domain'
  | 'hub_domain'
  | 'tinyauth_domain'
  | 'people'
  | 'agents'
  | 'allow_domains'
  | 'netbird_address'
  | 'netbird_url'
  | 'netbird_users_group';
export type ChoiceKey = 'reach' | 'network' | 'storage';

// `agentctl setup`'s command-line answers; null = not given.
export interface Flags {
  reach?: string | null;
  admin?: string | null;
  domain?: string | null;
  hub_domain?: string | null;
  tinyauth_domain?: string | null;
  people?: string | null;
  agents?: string | null;
  allow_domains?: string | null;
  netbird_address?: string | null;
  netbird_url?: string | null;
  netbird_users_group?: string | null;
  storage?: string | null;
  android?: boolean | null;
  ios?: boolean | null;
  deploy?: string | null;
  isolation?: string | null;
  name?: string | null;
  network?: string | null;
  https?: boolean | null;
  yes?: boolean;
  config_only?: boolean;
}

export interface Facts {
  name: string;
  tailnet: string;
  netbird: { fqdn: string; address: string }; // this machine's NetBird name and address, '' when it has none
  kvm: boolean;
  wsl: boolean;
}

// What tomlText writes; keys appear as answers() works through the questions.
export interface Answers {
  reach: string; // a REACH key
  admin?: string | null;
  domain?: string | null;
  hub_domain?: string | null;
  network?: string; // a NETWORK key
  https?: boolean;
  zone?: string;
  tinyauth_domain?: string | null;
  allow_domains?: string[];
  netbird_address?: string;
  netbird_url?: string;
  netbird_users_group?: string;
  agents: [email: string, id: string][];
  storage: string;
  android: boolean;
  ios: boolean;
  deploy: string;
  isolation: string;
  name: string;
  tailscale: boolean;
}

// The steps setup runs once the config is there.
export interface SetupSteps {
  // what the machine must be able to do, found out before anything is changed (stops on what no step can fix)
  check: (cfg: Cluster) => Effect.Effect<unknown, Fails>;
  init: () => Effect.Effect<unknown, Fails>;
  install: (cfg: Cluster) => Effect.Effect<unknown, Fails>;
  cloudflare: (cfg: Cluster) => Effect.Effect<unknown, Fails>;
  apply: (cfg: Cluster) => Effect.Effect<unknown, Fails>;
}

export interface Where {
  hub: string;
}

export interface SetupResult {
  config: string;
  open?: Where;
}

// A question put to the person, and what they typed.
export type Ask = (question: string) => Effect.Effect<string, Fails>;

export interface SetupOptions {
  ask?: Ask;
  interactive?: boolean;
  steps?: SetupSteps;
  facts?: () => Facts;
}

// Takes each answer from its flag, else asks at a terminal, else uses the default; collects what's missing.
export interface Asker {
  readonly flags: Flags;
  readonly interactive: boolean;
  readonly ask: Ask;
  readonly missing: string[];
  get(
    key: TextKey,
    question: string,
    def?: string | null,
    flag?: string | null,
    check?: (v: string) => unknown,
  ): Effect.Effect<string | null, Fails>;
  choose(key: ChoiceKey, question: string, options: Record<string, string>, def: string): Effect.Effect<string, Fails>;
  yes(question: string, def?: boolean): Effect.Effect<boolean, Fails>;
}

export const REACH: Record<string, string> = {
  me: 'just me, on my own network: plain ports over my tailnet or LAN, no sign-in page',
  tailnet: 'several people on one tailnet: HTTPS by tailscale serve, the tailnet is the sign-in',
  netbird: 'several people on one NetBird network: plain http over the tunnel, each person is their NetBird user',
  cloudflare: 'Cloudflare: a tunnel plus Cloudflare Access (Google, Microsoft or a code by email)',
  tinyauth: 'Google sign-in on the server itself (public ports)',
};
export const NETWORK: Record<string, string> = {
  private: 'only devices on your Cloudflare One (WARP) client, over the tunnel: no public address at all',
  public: 'a public address with a Cloudflare sign-in page in front',
};
export const DEFAULT_NETBIRD_URL = 'https://api.netbird.io';
export const FIRST_PORT = 7101;
export const PORT_STEP = 10;
export const HUB_PORT = 7190;
export const TOOLS = ['t3', 'accounts', 'browser', 'terminal', 'files'];

export const blank = (v: unknown): boolean =>
  v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);

// Whether any answer was given on the command line.
export const hasAnswers = (flags: Flags): boolean =>
  (['reach', 'admin', 'domain', 'people', 'agents'] as const).some((k) => !blank(flags[k]));

// This machine's NetBird name and address in `netbird status --json`, '' for each that is not there.
export const netbirdOf = (json: string): Facts['netbird'] => {
  try {
    const got = JSON.parse(json) as { fqdn?: unknown; netbirdIp?: unknown };
    return {
      fqdn: typeof got.fqdn === 'string' ? got.fqdn.replace(/\.+$/, '').toLowerCase() : '',
      address: typeof got.netbirdIp === 'string' ? (got.netbirdIp.split('/')[0] ?? '') : '',
    };
  } catch {
    return { fqdn: '', address: '' };
  }
};

// The tailnet name in `tailscale status --json` (without its trailing dot), '' when there is none.
export const tailnetOf = (json: string): string => {
  try {
    const got = JSON.parse(json) as { Self?: { DNSName?: unknown } | null };
    const name = got.Self?.DNSName;
    return typeof name === 'string' ? name.replace(/\.+$/, '') : '';
  } catch {
    return '';
  }
};
