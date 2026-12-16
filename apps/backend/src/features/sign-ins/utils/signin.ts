// Claude / Codex / GitHub / Expo sign-ins through each official CLI, driven in tmux (device code, or a link and a
// pasted code). Whether each is signed in is cached and checked again in the background: `codex login status` can
// take minutes under load.
import { pathExists, removeTree, statOf, writeText } from '@/core/files.ts';
import type { Flow } from '@agentlab/core/accounts';
import { connectors } from '@/features/connectors/index.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { openCallback } from './callback.ts';
import { flash } from './flash.ts';

interface FlowSpec {
  name: string;
  login: string;
  logout: string;
  hint: string;
  link?: string; // the link to show starts with this (gh prints others first)
}

export const FLOWS: Record<string, FlowSpec> = {
  claude: {
    name: 'Claude',
    login: 'claude auth login',
    logout: 'claude auth logout',
    hint: 'Approve with the Claude account this agent should use. If the page shows a code, paste it below.',
  },
  codex: {
    name: 'Codex',
    login: 'codex login --device-auth',
    logout: 'codex logout',
    hint: 'Open the link, sign in with ChatGPT and enter the code shown here.',
  },
  github: {
    name: 'GitHub',
    login:
      'GH_PROMPT_DISABLED=1 gh auth login --hostname github.com --git-protocol https ' +
      '--web --scopes workflow --skip-ssh-key --insecure-storage',
    logout: 'gh auth logout --hostname github.com </dev/null',
    hint: 'Open the link and enter the code. This signs in git, the gh CLI and the GitHub MCP server.',
    link: 'https://github.com/login/device',
  },
  expo: {
    name: 'Expo',
    login: 'eas login --device',
    logout: 'eas logout',
    hint: 'Open the link and approve. If the page shows a number, pick the same one in the terminal below.',
    link: 'https://expo.dev/',
  },
};
export const AI_FLOWS = ['claude', 'codex'] as const;
export const TOOL_FLOWS = ['expo'] as const;
const CODE_FLOWS = new Set(['codex', 'github', 'expo']);
const CODEX_BROWSER_LOGIN = 'codex login'; // for workspaces with device-code login turned off
const CODEX_CALLBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1):1455\/\S+$/; // Safari drops "http://"
const URL_RE = /https:\/\/\S+/g;
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/;
const DONE = /success|logged in|signed in|authentication complete/i;
export const KEYS: Record<string, string> = { Enter: 'Enter', '↑': 'Up', '↓': 'Down', Esc: 'Escape' };
const STATUS_TTL_MS = 60_000;

export interface Status {
  signedIn: boolean;
  detail: string;
}

interface Cached extends Status {
  at: number;
}

// Each flow's last check; one check per flow runs at a time.
export class SignIns {
  private readonly cache = new Map<string, Cached>();
  private readonly busy = new Map<string, Promise<void>>();
  private readonly ctx: Ctx;
  check: (flow: string) => Promise<Status>; // replaced in tests

  constructor(ctx: Ctx) {
    this.ctx = ctx;
    this.check = (flow) => check(ctx, flow);
  }

  // fresh: wait for a new check (right after a sign-in)
  async status(flow: string, fresh = false): Promise<Status> {
    const cached = this.cache.get(flow);
    if (fresh || !cached) {
      await this.refresh(flow);
      const checked = this.cache.get(flow);
      return checked ? { signedIn: checked.signedIn, detail: checked.detail } : { signedIn: false, detail: '' };
    }
    if (this.ctx.now() - cached.at > STATUS_TTL_MS || (await this.ctx.logins.sessions.active(flow))) {
      void this.refresh(flow);
    }
    return { signedIn: cached.signedIn, detail: cached.detail };
  }

  refresh(flow: string): Promise<void> {
    const running = this.busy.get(flow);
    if (running) return running;
    const done = this.check(flow)
      .then((s) => {
        this.cache.set(flow, { ...s, at: this.ctx.now() });
      })
      .catch((error: unknown) => {
        this.ctx.log.warn(`sign-in check of ${flow} failed:`, error);
      })
      .finally(() => this.busy.delete(flow));
    this.busy.set(flow, done);
    return done;
  }

  forget(flow: string): void {
    this.cache.delete(flow);
  }
}

export async function check(ctx: Ctx, flow: string): Promise<Status> {
  if (flow === 'claude') {
    const r = await ctx.sh.run('claude auth status');
    let d: unknown;
    try {
      d = JSON.parse(r.out);
    } catch {
      return { signedIn: r.code === 0, detail: '' };
    }
    if (!isRecord(d) || r.code !== 0 || d['authMethod'] === undefined || d['authMethod'] === null) {
      return { signedIn: false, detail: '' };
    }
    if (d['authMethod'] === 'none') return { signedIn: false, detail: '' };
    const acct = isRecord(d['account']) ? d['account'] : {};
    const who = str(d['email']) || str(acct['email']) || str(d['organizationName']);
    const plan = str(d['subscriptionType']) || str(acct['subscriptionType']) || str(d['authMethod']);
    return { signedIn: true, detail: [who, plan].filter(Boolean).join(' · ') };
  }
  if (flow === 'github') {
    const r = await ctx.sh.run('gh api user --jq .login');
    return r.code === 0 && r.out ? { signedIn: true, detail: `@${r.out}` } : { signedIn: false, detail: '' };
  }
  if (flow === 'expo') {
    const r = await ctx.sh.run('eas whoami');
    return r.code === 0 && r.out
      ? { signedIn: true, detail: r.out.split('\n')[0] ?? '' }
      : { signedIn: false, detail: '' };
  }
  const r = await ctx.sh.run('codex login status');
  const ok = r.code === 0 && !/not logged in/i.test(r.out);
  return { signedIn: ok, detail: ok && r.out ? (r.out.split('\n')[0] ?? '') : '' };
}

// When the agent's model login was last written, epoch ms (0: none): Claude's and Codex's credentials, the account
// pool's config, and the env file (CLAUDE_CODE_OAUTH_TOKEN). A sign-in or a token refresh writes them; an expired
// login that cannot be renewed does not, so a time newer than a failed run means the login works again.
export function loginChangedAt(ctx: Ctx): number {
  const p = ctx.paths;
  let newest = 0;
  for (const file of [p.claudeCredentials, p.codexAuth, p.teamclaude, p.envFile]) {
    try {
      newest = Math.max(newest, statOf(file).mtimeMs);
    } catch {
      // not there: that login is not in use
    }
  }
  return newest;
}

// git uses gh's credentials, and the GitHub MCP server uses gh's token.
export async function afterGithubLogin(ctx: Ctx, signIns: SignIns): Promise<void> {
  await ctx.sh.run('gh auth setup-git');
  const tok = await ctx.sh.run('gh auth token');
  if (tok.code !== 0 || !tok.out) return;
  const header = `Bearer ${tok.out}`;
  if (await connectors.tokenWorks(ctx, connectors.GITHUB_MCP, header)) {
    const who = (await signIns.status('github', true)).detail;
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, header, who);
  } else {
    flash(
      ctx,
      'GitHub sign-in worked for git and gh, but the GitHub MCP server refused that token. ' +
        'Paste a personal access token on the GitHub row to enable the MCP tools.',
    );
  }
}

export interface FlowState {
  signedIn: boolean;
  detail: string;
  active: boolean;
  url: string;
  code: string;
  done: boolean;
  screen: string;
}

export async function state(ctx: Ctx, signIns: SignIns, flow: string): Promise<FlowState> {
  const spec = FLOWS[flow];
  if (!spec) throw new Error(`no sign-in ${flow}`);
  const { signedIn, detail } = await signIns.status(flow);
  const active = await ctx.logins.sessions.active(flow);
  const screen = active ? await ctx.logins.sessions.screen(flow) : '';
  const urls = [...screen.matchAll(URL_RE)].map((m) => m[0].replace(/[.,)]+$/, ''));
  const code = CODE_FLOWS.has(flow) && ctx.logins.mode(flow) !== 'browser' ? (DEVICE_CODE.exec(screen)?.[0] ?? '') : '';
  const done = signedIn && (DONE.test(screen) || flow === 'github');
  if (done || screen.includes('[login finished]')) ctx.logins.finished(flow);
  if (flow === 'github' && signedIn && !pathExists(ctx.paths.ghWired)) {
    writeText(ctx.paths.ghWired, ''); // once per container run
    const wired = (await ctx.sh.run('git config --global --get-regexp credential')).out;
    if (!('github' in connectors.load(ctx)) || !wired) await afterGithubLogin(ctx, signIns);
  }
  const seen = urls.find((u) => u.startsWith(spec.link ?? 'https://')) ?? '';
  const url = active ? ctx.logins.link(flow, seen) : '';
  return { signedIn, detail, active, url, code, done, screen: screen.slice(-4000) };
}

export async function flowOf(ctx: Ctx, signIns: SignIns, flow: string): Promise<Flow> {
  const spec = FLOWS[flow];
  if (!spec) throw new Error(`no sign-in ${flow}`);
  return {
    key: flow,
    name: spec.name,
    hint: spec.hint,
    mode: ctx.logins.mode(flow),
    ...(await state(ctx, signIns, flow)),
  };
}

export async function start(ctx: Ctx, flow: string, how = 'default'): Promise<void> {
  if (flow === 'github') removeTree(ctx.paths.ghWired);
  const cmd = flow === 'codex' && how === 'browser' ? CODEX_BROWSER_LOGIN : (FLOWS[flow]?.login ?? '');
  await ctx.logins.start(flow, cmd, how);
}

// A pasted code, or (Codex's browser sign-in) the localhost:1455 address the browser could not open.
export async function send(ctx: Ctx, flow: string, text: string): Promise<void> {
  if (flow === 'codex' && CODEX_CALLBACK.test(text)) await openCallback(ctx, text);
  else await ctx.logins.sessions.type(flow, text);
}

export async function key(ctx: Ctx, flow: string, name: string): Promise<void> {
  if (Object.values(KEYS).includes(name)) await ctx.logins.sessions.key(flow, name);
}

export async function logout(ctx: Ctx, signIns: SignIns, flow: string): Promise<void> {
  await ctx.sh.run(FLOWS[flow]?.logout ?? 'true');
  signIns.forget(flow);
  if (flow === 'github') await connectors.unregister(ctx, 'github');
}

// '' when the token works for the GitHub MCP server, else why not.
export async function saveGithubToken(ctx: Ctx, signIns: SignIns, token: string): Promise<string> {
  const header = `Bearer ${token}`;
  if (!(await connectors.tokenWorks(ctx, connectors.GITHUB_MCP, header))) {
    return 'The GitHub MCP server rejected that token. Check it has the repo and read:org scopes.';
  }
  await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, header, (await signIns.status('github')).detail);
  return '';
}
