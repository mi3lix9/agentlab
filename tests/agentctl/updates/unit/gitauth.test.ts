// [updates] git_auth = "host-agent": a private GitHub checkout is fetched with the host agent's own GitHub sign-in.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { RunOptions } from '#agentctl/src/core/util.ts';
import type { HostAgentState } from '#agentctl/src/features/host-agent/index.ts';
import { fetchArgs, ghToken, githubRepo, TOKEN_ENV } from '#agentctl/src/features/updates/utils/gitauth.ts';
import { ONE, problems, quiet } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, type Answer } from '#tests/agentctl/support/layers.ts';
import { cluster, failureOf } from '#tests/agentctl/support/update-stack.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

const HOSTS = `github.com:
    users:
        sara:
            oauth_token: gho_sara
    git_protocol: https
    user: sara
`;

describe('githubRepo', () => {
  test('reads owner/repo from https and ssh remotes', () => {
    expect(githubRepo('git@github.com:example-org/agentlab.git')).toBe('example-org/agentlab');
    expect(githubRepo('https://github.com/example-org/agentlab.git')).toBe('example-org/agentlab');
    expect(githubRepo('https://x-access-token@github.com/o/r')).toBe('o/r');
    expect(githubRepo('ssh://git@github.com/o/r.git\n')).toBe('o/r');
  });

  test('anything else is not a GitHub repository', () => {
    expect(githubRepo('https://gitlab.com/o/r.git')).toBeNull();
    expect(githubRepo('/srv/origin')).toBeNull();
    expect(githubRepo('')).toBeNull();
  });
});

describe('ghToken', () => {
  test("the active user's token, or the old single-user one", () => {
    expect(ghToken(HOSTS)).toBe('gho_sara');
    expect(ghToken('github.com:\n    oauth_token: gho_old\n    user: sara\n')).toBe('gho_old');
  });

  test('no sign-in, another host or a broken file is no token', () => {
    expect(ghToken(null)).toBeNull();
    expect(ghToken('')).toBeNull();
    expect(ghToken('gitlab.com:\n    oauth_token: x\n')).toBeNull();
    expect(ghToken('github.com:\n    users:\n        sara: {}\n    user: sara\n')).toBeNull();
    expect(ghToken('github.com: [')).toBeNull();
  });
});

describe('fetchArgs', () => {
  test('the token comes from the environment, never argv, and no other helper runs', () => {
    const args = fetchArgs('o/r', 'main');
    expect(args.slice(0, 2)).toEqual(['-c', 'credential.helper=']);
    expect(args[3]).toContain(`$${TOKEN_ENV}`);
    expect(args.slice(-2)).toEqual(['https://github.com/o/r.git', '+refs/heads/main:refs/remotes/origin/main']);
  });
});

describe('the setting', () => {
  test('"host-agent" and "none" load, an older file without it loads, and "admin" is gone', () => {
    expect(problems(ONE, { updates__git_auth: 'host-agent' })).toBe('');
    expect(problems(ONE, { updates__git_auth: 'none' })).toBe('');
    expect(problems(ONE)).toBe('');
    expect(problems(ONE, { updates__git_auth: 'admin' })).toContain(
      '[updates] git_auth must be "none" or "host-agent"',
    );
  });
});

describe('Pull with git_auth = "host-agent"', () => {
  const ON = '\n[host_agent]\nenabled = true\nport = 7181\n\n[updates]\ngit_auth = "host-agent"\n';
  const OFF = '\n[updates]\ngit_auth = "host-agent"\n';

  // the host agent's state: its sign-ins by name, and the text of its gh sign-in (null: no such file)
  function hostAgent(signedIn: Record<string, boolean>, gh: string | null) {
    const asked: string[] = [];
    const state = {
      signedIn: (home: string) => {
        asked.push(`signedIn ${home}`);
        return Effect.succeed(signedIn);
      },
      readSignIn: (home: string, name: string) => {
        asked.push(`readSignIn ${home} ${name}`);
        return Effect.succeed(gh ?? undefined);
      },
    } as unknown as Partial<HostAgentState>;
    return { asked, state };
  }

  function pullWith(opts: { extra?: string; gh?: string | null; fetchRc?: number; origin?: string }) {
    const { extra = ON, gh = HOSTS, fetchRc = 0, origin = 'git@github.com:o/r.git' } = opts;
    const calls: { cmd: string[]; opts: RunOptions }[] = [];
    const run = fakeRun((cmd, runOpts): Answer => {
      calls.push({ cmd, opts: runOpts });
      if (cmd.includes('rev-parse') && cmd.includes('--short')) return [0, 'aaa'];
      const sub = cmd[3] === '-c' ? 'auth-fetch' : (cmd[3] ?? '');
      if (sub === 'remote') return [0, `${origin}\n`];
      if (sub === 'auth-fetch') return [fetchRc, fetchRc ? 'fatal: Authentication failed' : ''];
      return [0, ''];
    });
    const cfg = cluster('/srv/agentlab', extra);
    const host = hostAgent({ claude: true, codex: true, gh: gh !== null }, gh);
    const { command } = updatesWith({ util: { run }, hostAgent: host.state });
    return { calls, asked: host.asked, cfg, pull: command.pull('main', cfg) };
  }

  const plainFetch = (calls: { cmd: string[] }[]) =>
    calls.some((c) => c.cmd.join(' ').includes('fetch --quiet origin main'));

  test("fetches with the host agent's own sign-in, read from its home", async () => {
    const { asked, calls, cfg, pull } = pullWith({});
    await Effect.runPromise(pull);
    const home = cfg.host_agent.home;
    expect(asked).toEqual([`signedIn ${home}`, `readSignIn ${home} gh`]);
    expect(calls.find((c) => c.cmd.includes('fetch'))?.cmd).toContain('https://github.com/o/r.git');
    expect(plainFetch(calls)).toBe(false);
  });

  test('the token reaches git only in the environment of that one fetch', async () => {
    const { calls, pull } = pullWith({});
    await Effect.runPromise(pull);
    const fetch = calls.find((c) => c.cmd.includes('fetch'));
    expect(fetch?.cmd.join(' ')).not.toContain('gho_sara');
    expect(fetch?.cmd.slice(3, 5)).toEqual(['-c', 'credential.helper=']);
    expect(fetch?.opts.env?.[TOKEN_ENV]).toBe('gho_sara');
    expect(fetch?.opts.env?.['GIT_TERMINAL_PROMPT']).toBe('0');
    for (const c of calls) if (c !== fetch) expect(c.opts.env?.[TOKEN_ENV]).toBeUndefined();
    expect(calls.map((c) => c.cmd.join(' ')).filter((c) => c.includes('gho_sara'))).toEqual([]);
  });

  test('the host agent off fails the update, saying what to do, and nothing is fetched', async () => {
    const { calls, pull } = pullWith({ extra: OFF });
    const message = await failureOf(pull);
    expect(message).toContain('the host agent is off');
    expect(message).toContain('[host_agent] enabled = true');
    expect(message).toContain('Agents → host → Sign-ins');
    expect(calls.some((c) => c.cmd.includes('fetch'))).toBe(false);
  });

  test('a host agent not signed in to GitHub fails the update, saying what to do, with no plain fetch', async () => {
    const { calls, pull } = pullWith({ gh: null });
    const message = await failureOf(pull);
    expect(message).toContain('the host agent is not signed in to GitHub');
    expect(message).toContain('Agents → host → Sign-ins');
    expect(calls.some((c) => c.cmd.includes('fetch'))).toBe(false);
  });

  test('a gh file without a github.com token is not signed in either', async () => {
    const { calls, pull } = pullWith({ gh: 'gitlab.com:\n    oauth_token: other\n' });
    expect(await failureOf(pull)).toContain('not signed in to GitHub');
    expect(calls.some((c) => c.cmd.includes('fetch'))).toBe(false);
  });

  test('an origin that is not on github.com gets the plain fetch, with a warning, and the host agent is not read', async () => {
    quiet();
    const { asked, calls, pull } = pullWith({ origin: 'https://gitlab.example.com/o/r.git' });
    await Effect.runPromise(pull);
    expect(plainFetch(calls)).toBe(true);
    expect(asked).toEqual([]);
  });

  test('without git_auth the plain fetch runs and the host agent is not read', async () => {
    const { asked, calls, pull } = pullWith({ extra: '' });
    await Effect.runPromise(pull);
    expect(plainFetch(calls)).toBe(true);
    expect(calls.some((c) => c.opts.env?.[TOKEN_ENV])).toBe(false);
    expect(asked).toEqual([]);
  });

  test('a refused token fails the pull without printing it', async () => {
    const { pull } = pullWith({ fetchRc: 128 });
    const message = await failureOf(pull);
    expect(message).toContain("with the host agent's GitHub sign-in failed");
    expect(message).toContain('Authentication failed');
    expect(message).not.toContain('gho_sara');
  });
});
