// The image's shell scripts that stay shell (tools.sh, the Docker engine wrappers, the T3 threads hook, the emulator's
// non-dumpable preload), tested as the Python suite did.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
const TOOLS = join(IMAGE, 'tools.sh');
const PATH = process.env['PATH'] ?? '/usr/bin:/bin';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'image-scripts-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Ran {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string[], env: Record<string, string>, input?: string): Ran {
  const stdin = input === undefined ? 'ignore' : Buffer.from(input);
  const p = Bun.spawnSync(cmd, { env, cwd: dir, stdin, timeout: 30_000 }); // a core would land in the test folder
  return {
    code: p.exitCode,
    signal: p.signalCode ? String(p.signalCode) : null,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString(),
  };
}

function executable(path: string, body = '#!/bin/sh\n'): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

// tools.sh, sourced in bash with `sleep` a no-op and HOME in the test folder.
function tools(body: string, env: Record<string, string> = {}): Ran {
  return run(['bash', '-c', `source "${TOOLS}"; sleep() { :; }; ${body}`], { PATH, HOME: dir, ...env });
}

// A fake `ip` reporting each round's addresses in turn (the last one repeats) -> the environment that uses it.
function addresses(...rounds: string[][]): Record<string, string> {
  rounds.forEach((addrs, i) => {
    writeFileSync(
      join(dir, `round${i}`),
      addrs.map((a, n) => `2: eth${n} inet ${a}/24 brd x scope global eth${n}\n`).join(''),
    );
  });
  executable(
    join(dir, 'bin', 'ip'),
    '#!/bin/bash\n' +
      `n=$(cat ${dir}/count 2>/dev/null || echo 0); echo $((n + 1)) > ${dir}/count\n` +
      `f=${dir}/round$n; [ -f "$f" ] || f=${dir}/round${rounds.length - 1}; cat "$f"\n`,
  );
  return { PATH: `${join(dir, 'bin')}:${PATH}` };
}

test('no wait outside Coolify', () => {
  expect(tools('wait_for_final_network; echo done', { AGENTLAB_WAIT_NETWORK: '' }).stdout.trim()).toBe('done');
});

test('starts at once when already on its own network', () => {
  const out = tools('wait_for_final_network; echo done', {
    ...addresses(['10.207.1.2']),
    AGENTLAB_WAIT_NETWORK: '10.207.1.2',
  });
  expect(out.stdout.trim()).toBe('done');
  expect(out.stdout).not.toContain('waiting');
});

test("waits until Coolify's network is gone", () => {
  const env = addresses(['10.0.5.3', '10.207.1.2'], ['10.0.5.3', '10.207.1.2'], ['10.207.1.2']);
  const out = tools('wait_for_final_network; echo done', { ...env, AGENTLAB_WAIT_NETWORK: '10.207.1.2' });
  expect(out.stdout).toContain('waiting until this container is on its own network only');
  expect(out.stdout).toContain('network settled after 4s');
  expect(out.stdout.trim().endsWith('done')).toBe(true);
});

test('gives up waiting after the limit', () => {
  const env = addresses(['10.0.5.3', '10.207.1.2']);
  const out = tools('wait_for_final_network; echo done', {
    ...env,
    AGENTLAB_WAIT_NETWORK: '10.207.1.2',
    NETWORK_WAIT_S: '6',
  });
  expect(out.stdout).toContain('starting anyway');
  expect(out.stdout.trim().endsWith('done')).toBe(true);
});

test('curl never waits on a dead connection', () => {
  tools('write_curlrc');
  const rc = readFileSync(join(dir, '.cache', 'agentlab', 'curl', '.curlrc'), 'utf8').split('\n');
  for (const line of ['connect-timeout = 20', 'retry = 5', 'retry-all-errors', 'speed-limit = 1024', 'speed-time = 60'])
    expect(rc).toContain(line);
});

test('attempt retries, then succeeds', () => {
  const counter = join(dir, 'tries');
  const cmd = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n + 1)) > ${counter}; [ "$n" -ge 2 ]`;
  const out = tools(`attempt demo 5 bash -c '${cmd}' && echo ok`);
  expect(out.stdout.trim().endsWith('ok')).toBe(true);
  expect(out.stdout.match(/demo: attempt \d failed/g)?.length).toBe(2);
});

test('attempt cuts off a stall and says so', () => {
  const out = tools('attempt stall 1 bash -c "exec /bin/sleep 30" || echo gave-up');
  expect(out.stdout.trim().endsWith('gave-up')).toBe(true);
  expect(out.stdout.split('stalled past its time limit').length - 1).toBe(3);
}, 30_000);

test('every installer goes through attempt', () => {
  const text = readFileSync(TOOLS, 'utf8');
  for (const name of [
    'Claude Code install',
    'Bun install',
    'bun ${1}',
    'bun add ${1}',
    'T3 Code install',
    'herdr install',
    'herdr download',
  ])
    expect(text).toContain(`attempt "${name}"`);
  for (const line of text.split('\n')) {
    if (/curl .*\| *(ba)?sh/.test(line) && !line.includes('NONINTERACTIVE')) expect(line).toContain('set -o pipefail');
  }
});

test('the entrypoint waits for the network before installing', () => {
  const text = readFileSync(join(IMAGE, 'entrypoint.sh'), 'utf8');
  expect(text.indexOf('wait_for_final_network')).toBeLessThan(text.indexOf('install_missing_tools\n'));
});

const INSTALLED = ['claude', 't3', 'herdr'];
const BUN_COMMANDS = ['codex', 'playwright-mcp', 'mcp-remote', 'eas', 'teamclaude'];

// install_missing_tools with Bun and these commands in ~/.bun/bin -> what it asked Bun to do.
function bunCalls(commands: readonly string[]): string[] {
  for (const name of INSTALLED) executable(join(dir, 'bin', name));
  executable(join(dir, '.bun', 'bin', 'bun'), `#!/bin/sh\necho "$*" >> ${dir}/bun-calls\n`);
  for (const name of commands) executable(join(dir, '.bun', 'bin', name));
  mkdirSync(join(dir, 'logs'));
  tools('install_missing_tools', { PATH: `${join(dir, 'bin')}:/usr/bin:/bin` });
  const calls = join(dir, 'bun-calls');
  return existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
}

test('a start with every tool installs nothing', () => {
  expect(bunCalls(BUN_COMMANDS)).toEqual([]);
});

test('a missing tool installs the Bun tools and trusts their scripts', () => {
  const calls = bunCalls(BUN_COMMANDS.slice(0, -1));
  expect(calls[0]?.startsWith('add -g @openai/codex@latest ')).toBe(true);
  expect(calls[0]).toContain('@karpeleslab/teamclaude@latest');
  expect(calls[1]).toBe('pm -g trust --all');
});

test('a retired Bun tool is removed from a home that has it', () => {
  expect(bunCalls([...BUN_COMMANDS, 'cyrus'])).toEqual(['remove -g cyrus-ai']);
});

test('old npm copies go once the Bun ones are in', () => {
  const npm = join(dir, '.npm-global');
  for (const pkg of ['@openai/codex', 'mcp-remote', 'left-pad'])
    mkdirSync(join(npm, 'lib', 'node_modules', pkg), { recursive: true });
  mkdirSync(join(npm, 'bin'));
  for (const cmd of ['codex', 'mcp-remote', 'left-pad']) symlinkSync('/dev/null', join(npm, 'bin', cmd));
  bunCalls(BUN_COMMANDS);
  expect(readdirSync(join(npm, 'bin')).toSorted()).toEqual(['left-pad']); // the agent's own stays
  expect(existsSync(join(npm, 'lib', 'node_modules', '@openai', 'codex'))).toBe(false);
  expect(existsSync(join(npm, 'lib', 'node_modules', 'left-pad'))).toBe(true);
});

test('old npm copies stay while a Bun tool is missing', () => {
  mkdirSync(join(dir, '.npm-global', 'bin'), { recursive: true });
  symlinkSync('/dev/null', join(dir, '.npm-global', 'bin', 'codex'));
  bunCalls([]); // the fake Bun installs nothing
  expect(readdirSync(join(dir, '.npm-global', 'bin'))).toEqual(['codex']);
});

// agent-dockerd with stand-ins for sudo and the rootless script -> the command it ran.
function engine(isolation: string): string {
  for (const name of ['sudo', 'dockerd-rootless.sh']) executable(join(dir, name), `#!/bin/sh\necho "${name} $*"\n`);
  const out = run(['bash', join(IMAGE, 'agent-dockerd')], { PATH: `${dir}:${PATH}`, AGENTLAB_ISOLATION: isolation });
  expect(out.code).toBe(0);
  return out.stdout.trim();
}

test('Sysbox runs the root engine through sudo', () => {
  expect(engine('sysbox')).toBe('sudo -n /usr/local/sbin/agent-dockerd-root');
});

test.each(['unconfined', ''])('otherwise rootless (%p)', (isolation) => {
  expect(engine(isolation)).toBe('dockerd-rootless.sh -H unix:///run/user/1000/dockerd.sock');
});

test('the root engine refuses outside a user namespace', () => {
  if (readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\s+/).join(' ') !== '0 0 4294967295') return; // in one
  const out = run(['bash', join(IMAGE, 'agent-dockerd-root')], { PATH });
  expect(out.code).toBe(1);
  expect(out.stderr).toContain('not in a user namespace');
});

test("the root engine's socket is for group docker only", () => {
  expect(readFileSync(join(IMAGE, 'agent-dockerd-root'), 'utf8')).toContain(
    'exec /usr/bin/dockerd -H unix:///run/user/1000/dockerd.sock --group docker',
  );
});

test('sudo allows exactly one command', () => {
  const dockerfile = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  const rules = [...dockerfile.matchAll(/echo '(agent [^']*)' > \/etc\/sudoers\.d\//g)].map((m) => m[1]);
  expect(rules).toEqual(['agent ALL=(root) NOPASSWD: /usr/local/sbin/agent-dockerd-root ""']); // "": no arguments
  expect(dockerfile).toContain('usermod -aG docker agent');
  expect(dockerfile).toContain('COPY --chmod=755 image/agent-dockerd-root /usr/local/sbin/');
});

test('supervisord starts the engine through the wrapper', () => {
  const conf = readFileSync(join(IMAGE, 'supervisord.conf'), 'utf8');
  const section = conf.split('[program:dockerd]')[1]?.split('[program:')[0] ?? '';
  expect(section).toContain('command=nice -n 10 /usr/local/bin/agent-dockerd');
  expect(section).toContain('autostart=false');
});

// The programs whose children are the people's own work (T3's turns, the shells), which a restart of the program leaves be.
const KEEPS_CHILDREN = new Set(['t3', 'terminal', 'herdr']);

test('every supervisord program that starts children stops them with itself, so a stop never waits on a stray', () => {
  const conf = readFileSync(join(IMAGE, 'supervisord.conf'), 'utf8');
  const sections = conf.split(/^\[program:/m).slice(1);
  const names = sections.map((s) => s.slice(0, s.indexOf(']')));
  expect(names).toContain('agent-worker');
  const loose = sections
    .filter((s) => !KEEPS_CHILDREN.has(s.slice(0, s.indexOf(']'))))
    .filter((s) => !/^stopasgroup=true$/m.test(s) || !/^killasgroup=true$/m.test(s))
    .map((s) => s.slice(0, s.indexOf(']')));
  // single processes with no children of their own: the display, the VNC server, noVNC's proxy and the queue
  expect(loose).toEqual(['xvfb', 'vnc', 'novnc', 'queue']);
});

test('the engine scripts are bash', () => {
  for (const name of ['agent-dockerd', 'agent-dockerd-root'])
    expect(readFileSync(join(IMAGE, name), 'utf8').split('\n')[0]).toBe('#!/bin/bash');
});

function hook(env: Record<string, string>, tool = 'Agent'): Ran {
  return run(['sh', join(IMAGE, 'use-t3-threads')], { PATH, ...env }, JSON.stringify({ tool_name: tool }));
}

interface Managed {
  permissions: { deny: string[] };
  hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
}

const managed = (): Managed => JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as Managed;

const CLAUDE_TOOLS = ['Agent', 'Task', 'TeamCreate'];
const CODEX_TOOLS = ['spawn_agent', 'spawn_agents_on_csv', 'send_input', 'resume_agent', 'wait_agent', 'close_agent'];

test('in a T3 chat a built-in subagent is turned into a T3 child thread', () => {
  const out = hook({ T3CODE_THREAD_ID: 'mcp:abc' });
  expect(out.code).toBe(2); // blocks the call; stderr goes back to the model
  expect(out.stderr).toContain('mcp__t3-code__delegate_task');
  expect(out.stderr).not.toContain('t3 thread start');
});

test('outside T3 a built-in subagent is blocked too, and the message gives the shell command', () => {
  const out = hook({});
  expect(out.code).toBe(2);
  expect(out.stderr).toContain('t3 thread start . "<the same instructions>" --wait');
  expect(out.stderr).toContain('--worktree <base-branch> --branch <name>');
  expect(out.stderr).not.toContain('delegate_task');
});

test('every tool the managed settings and the Codex requirements match is blocked, in and out of T3', () => {
  const claude = new RegExp(managed().hooks.PreToolUse[0]?.matcher ?? '');
  const codex = /^matcher = "(.+)"$/m.exec(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8'))?.[1] ?? '';
  expect(CLAUDE_TOOLS.every((t) => claude.test(t))).toBe(true);
  expect(CODEX_TOOLS.every((t) => new RegExp(codex).test(t))).toBe(true);
  expect(claude.test('Workflow')).toBe(false);
  for (const tool of [...CLAUDE_TOOLS, ...CODEX_TOOLS]) {
    expect(hook({ T3CODE_THREAD_ID: 'mcp:abc' }, tool).code).toBe(2);
    expect(hook({}, tool).code).toBe(2);
  }
});

test('the managed settings deny the tools and hook them to the script, where user settings cannot undo it', () => {
  const settings = managed();
  expect(settings.permissions.deny).toEqual(CLAUDE_TOOLS);
  expect(settings.hooks.PreToolUse[0]?.matcher).toBe(`^(${CLAUDE_TOOLS.join('|')})$`);
  expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('/usr/local/bin/use-t3-threads');
  const docker = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  expect(docker).toContain('image/claude-managed-settings.json /etc/claude-code/managed-settings.json');
  expect(docker).toContain('image/codex-requirements.toml /etc/codex/requirements.toml');
  expect(docker).toContain('image/use-t3-threads /usr/local/bin/');
});

test('a folder a 644 COPY writes into is made first: COPY would make it 644 too, closed to the agent user', () => {
  const docker = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  const made = /install -d -m 755 (.+?) \\/.exec(docker)?.[1]?.split(' ') ?? [];
  const there = new Set(['/etc', '/etc/profile.d', ...made]); // the first two are in the base image already
  const targets = [...docker.matchAll(/^COPY --chmod=644 .* (\/\S+)$/gm)].map((m) => m[1] ?? '');
  const folders = targets.map((t) => t.slice(0, t.lastIndexOf('/')));
  expect(folders).toContain('/etc/codex');
  expect(folders.filter((f) => !there.has(f))).toEqual([]);
});

test('Claude Code and Codex hook every shell and MCP call to the review guard', () => {
  const claude = managed().hooks.PreToolUse[1];
  const toml = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')) as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const codex = toml.hooks.PreToolUse[1];
  for (const hooked of [claude, codex]) {
    expect(hooked?.hooks[0]?.command).toBe('/usr/local/bin/review-guard');
    const matches = new RegExp(hooked?.matcher ?? '');
    expect(
      ['Bash', 'mcp__github__merge_pull_request', 'mcp__claude_ai_Slack__slack_send_message'].every((t) =>
        matches.test(t),
      ),
    ).toBe(true);
    expect(matches.test('Read')).toBe(false);
  }
});

test('the Codex requirements pin its multi-agent features off and hook its subagent tools to the script', () => {
  const toml = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')) as {
    features: Record<string, boolean>;
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  expect(toml.features).toEqual({ multi_agent: false, multi_agent_v2: false });
  expect(toml.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('/usr/local/bin/use-t3-threads');
});

test('the policy and Codex config put the RTK wrappers on the tool shells only, and no hook rewrites a command', () => {
  const settings = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as {
    hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]>;
  };
  // each only blocks
  expect(settings.hooks['PreToolUse']?.map((h) => h.matcher)).toEqual([
    '^(Agent|Task|TeamCreate)$',
    '^(Bash|mcp__.*)$',
  ]);
  expect(JSON.stringify(settings)).not.toContain('rtk');
  const start = settings.hooks['SessionStart']?.[0]?.hooks[0]?.command ?? '';
  expect(start).toContain('CLAUDE_ENV_FILE'); // Claude's Bash tool shells alone, not its MCP servers or hooks
  expect(start).toContain('AGENT_TOOL_SHELL=1');
  const codex = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-config.toml'), 'utf8')) as {
    shell_environment_policy: { set: Record<string, string> };
  };
  expect(codex.shell_environment_policy.set).toEqual({ AGENT_TOOL_SHELL: '1' });
  expect(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')).not.toContain('rtk');
  expect(existsSync(join(IMAGE, 'rtk-hook'))).toBe(false);
  const dockerfile = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  expect(dockerfile).toContain('image/rtk-shims/rtk-shim image/rtk-shims/commands /usr/local/lib/agent-rtk/');
  expect(dockerfile).toContain('image/codex-config.toml /etc/codex/config.toml');
  expect(dockerfile).toContain('rtk-oss-x86_64-unknown-linux-musl.tar.gz'); // the Apache-2.0 edition only
  expect(dockerfile).toContain('RTK_TELEMETRY_DISABLED=1');
});

const SHIM = join(IMAGE, 'rtk-shims', 'rtk-shim');
const SHIMMED = readFileSync(join(IMAGE, 'rtk-shims', 'commands'), 'utf8')
  .split('\n')
  .filter(Boolean);

// The wrappers in a folder first on PATH, a stand-in `rtk` that records what it was asked, and stand-in tools that
// print what they were run as. Returns the shim folder and an env.
function rtkShims(opts: { settings?: string; rtk?: boolean } = {}): { shims: string; env: Record<string, string> } {
  const home = join(dir, 'home');
  mkdirSync(join(home, '.config', 'agent'), { recursive: true });
  if (opts.settings !== undefined) writeFileSync(join(home, '.config', 'agent', 'settings.json'), opts.settings);
  const shims = join(dir, 'shims');
  const real = join(dir, 'real');
  mkdirSync(shims, { recursive: true });
  for (const name of SHIMMED) {
    copyFileSync(SHIM, join(shims, 'rtk-shim'));
    chmodSync(join(shims, 'rtk-shim'), 0o755);
    if (!existsSync(join(shims, name))) symlinkSync('rtk-shim', join(shims, name));
    executable(
      join(real, name),
      `#!/bin/sh\necho "real ${name} $*"; echo "tool-shell=\${AGENT_TOOL_SHELL:-unset}"; exit "\${EXIT:-0}"\n`,
    );
  }
  const bin = join(dir, 'bin');
  if (opts.rtk !== false) {
    executable(
      join(bin, 'rtk'),
      '#!/bin/sh\necho "rtk $*"; case $PATH in *shims*) echo path-has-shims=1;; *) echo path-has-shims=0;; esac; exit "${EXIT:-0}"\n',
    );
  }
  const path = [shims, real, bin, '/usr/bin', '/bin'].join(':');
  return { shims, env: { PATH: path, HOME: home, AGENT_TOOL_SHELL: '1' } };
}

function shimmed(args: string[], opts: Parameters<typeof rtkShims>[0] = {}, extra: Record<string, string> = {}): Ran {
  const { env } = rtkShims(opts);
  return run(args, { ...env, ...extra });
}

test('a wrapper hands the command to rtk, by default and while the setting is on, with the folder off PATH', () => {
  for (const settings of ['', '{}', '{"token_efficiency": true}']) {
    const out = shimmed(['git', 'status'], settings ? { settings } : {});
    expect(out.stdout).toBe('rtk git status\npath-has-shims=0\n'); // no loop back, nothing it starts sees the wrappers
  }
});

test('every command rtk filters has a wrapper, and the rtk subcommands match', () => {
  for (const name of ['git', 'ls', 'grep', 'rg', 'find', 'docker', 'vitest', 'eslint']) expect(SHIMMED).toContain(name);
  for (const name of ['ls', 'grep', 'rg', 'find', 'vitest', 'jest', 'pytest', 'tsc', 'prettier', 'ruff', 'mypy']) {
    expect(shimmed([name, 'x']).stdout).toStartWith(`rtk ${name} x\n`);
  }
  expect(shimmed(['eslint', 'src']).stdout).toStartWith('rtk lint src\n');
});

test('a wrapper runs the real command while token efficiency is off, with the key spaced either way', () => {
  for (const settings of ['{"token_efficiency": false}', '{"token_efficiency":false,"code_mode":true}']) {
    const out = shimmed(['git', 'status'], { settings });
    expect(out.stdout).toBe('real git status\ntool-shell=unset\n');
  }
});

test('a wrapper runs the real command when rtk is missing', () => {
  expect(shimmed(['git', 'status'], { rtk: false }).stdout).toBe('real git status\ntool-shell=unset\n');
});

test("exit codes pass through, rtk's and the real command's", () => {
  expect(shimmed(['git', 'status'], {}, { EXIT: '3' }).code).toBe(3);
  expect(shimmed(['git', 'status'], { settings: '{"token_efficiency":false}' }, { EXIT: '4' }).code).toBe(4);
});

test('machine output and unfiltered subcommands run the real command', () => {
  for (const args of [
    ['git', 'status', '--porcelain'],
    ['git', 'status', '--porcelain=v2', '-z'],
    ['git', '-C', 'x', 'status', '-s'],
    ['git', 'log', '--format=%H'],
    ['git', 'log', '--pretty=format:%H'],
    ['git', 'diff', '--name-only'],
    ['git', 'branch', '--show-current'],
    ['git', 'rev-parse', 'HEAD'],
    ['git', '-c', 'x=y', 'config', 'user.name'],
    ['git', 'ls-files'],
    ['git', 'worktree', 'list'],
    ['docker', 'ps', '--format', '{{.ID}}'],
    ['docker', 'ps', '-q'],
    ['docker', 'inspect', 'x'],
    ['find', '.', '-name', 'x', '-print0'],
    ['find', '.', '-exec', 'rm', '{}', ';'],
    ['grep', '-c', 'x', 'f'],
    ['grep', '-l', 'x', 'f'],
    ['rg', '--files'],
    ['rg', '--json', 'x'],
    ['bun', 'run', 'build'],
    ['bun', 'install'],
    ['go', 'list', './...'],
    ['cargo', 'metadata'],
  ]) {
    expect(shimmed(args).stdout).toStartWith(`real ${args[0]} `);
  }
  expect(shimmed(['bun', 'test']).stdout).toStartWith('rtk bun test\n');
  expect(shimmed(['git', '-C', 'x', 'status']).stdout).toStartWith('rtk git -C x status\n');
  expect(shimmed(['ls', '-l']).stdout).toStartWith('rtk ls -l\n');
});

test('a wrapper leaves piped input alone', () => {
  const { env } = rtkShims();
  expect(run(['sh', '-c', 'echo x | grep x'], env).stdout).toStartWith('real grep x\n');
});

test('git status --porcelain through the wrappers is raw, and the hook of a compressed commit sees the real git', () => {
  const { shims } = rtkShims();
  const repo = join(dir, 'repo');
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  const git = ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  const quiet = { PATH: '/usr/bin:/bin', HOME: dir };
  expect(run(['git', 'init', '-q', repo], quiet).code).toBe(0);
  writeFileSync(join(repo, 'f'), 'x');
  // an rtk that runs the tool it is given, like the real one does, on the PATH it was handed
  executable(join(dir, 'bin', 'rtk'), '#!/bin/sh\nexec "$@"\n');
  executable(
    hook,
    `#!/bin/bash\n{ git status --porcelain; case ":$PATH:" in *:${shims}:*) echo -n shims=1;; *) echo -n shims=0;; esac; echo " shell=\${AGENT_TOOL_SHELL:-unset}"; } > "$HOME/hook.out"\n`,
  );
  const env = {
    PATH: [shims, join(dir, 'bin'), '/usr/bin', '/bin'].join(':'),
    HOME: dir,
    AGENT_TOOL_SHELL: '1',
    BASH_ENV: join(IMAGE, 'load-env.sh'),
    AGENT_RTK_SHIMS: shims,
  };
  const porcelain = run(['sh', '-c', 'cd "$0" && git status --porcelain', repo], env);
  expect(porcelain.stdout).toBe('?? f\n');
  expect(
    run(['sh', '-c', 'cd "$0" && git add f && git "$@"', repo, ...git.slice(1), 'commit', '-qm', 'x'], env).code,
  ).toBe(0);
  expect(readFileSync(join(dir, 'hook.out'), 'utf8')).toBe('A  f\nshims=0 shell=unset\n');
});

test('load-env.sh puts the wrappers first in a tool shell only, once', () => {
  const load = join(IMAGE, 'load-env.sh');
  const shell = (flag: string): string[] =>
    run(['bash', '-c', `${flag}; . "${load}"; . "${load}"; echo "$PATH" | tr : '\\n'`], {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      AGENT_RTK_SHIMS: '/rtk',
    }).stdout.split('\n');
  expect(shell('export AGENT_TOOL_SHELL=1').slice(0, 2)).toEqual(['/rtk', '/usr/local/lib/agent-shims']);
  expect(shell('export AGENT_TOOL_SHELL=1').filter((p) => p === '/rtk')).toHaveLength(1);
  expect(shell('true')).not.toContain('/rtk'); // T3, Accounts, agent-tools, MCP servers, git hooks
  expect(shell('true')[0]).toBe('/usr/local/lib/agent-shims');
});

test("the policy lets a worktree's chat reach the workspace its links point into, without asking", () => {
  const settings = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as {
    permissions: { additionalDirectories: string[] };
  };
  expect(settings.permissions.additionalDirectories).toEqual(['/workspace', '/tmp']);
});

const gcc = Bun.which('gcc');

// `android-emulator run` with a stand-in emulator (a small C program) in place of qemu.
function launch(mode: 'dumpable' | 'crash'): Ran {
  const lib = join(dir, 'nodump.so');
  expect(run(['gcc', '-shared', '-fPIC', '-o', lib, join(IMAGE, 'nodump.c')], { PATH }).code).toBe(0);
  const src = join(dir, 'probe.c');
  writeFileSync(
    src,
    '#include <signal.h>\n#include <stdio.h>\n#include <string.h>\n#include <sys/prctl.h>\n' +
      'int main(int c, char **v) { if (c > 1 && !strcmp(v[1], "crash")) raise(SIGSEGV);' +
      ' printf("%d\\n", prctl(PR_GET_DUMPABLE, 0, 0, 0, 0)); return 0; }\n',
  );
  const sdk = join(dir, 'sdk');
  expect(run(['gcc', '-o', join(dir, 'probe'), src], { PATH }).code).toBe(0);
  executable(join(sdk, 'emulator', 'emulator'), `#!/bin/sh\nexec ${join(dir, 'probe')} ${mode}\n`);
  return run(['bash', join(IMAGE, 'android-emulator'), 'run'], {
    PATH,
    ANDROID_SDK_ROOT: sdk,
    ANDROID_AVD_HOME: join(dir, 'avd'),
    AGENT_NODUMP: lib,
    HOME: dir,
  });
}

test.skipIf(!gcc)('the emulator runs non-dumpable', () => {
  const out = launch('dumpable');
  expect(out.stdout.trim()).toBe('0');
});

test.skipIf(!gcc)('a crashing emulator exits at once without a core', () => {
  const out = launch('crash');
  expect(out.signal).toBe('SIGSEGV');
  expect(readdirSync(dir).filter((f) => f.startsWith('core'))).toEqual([]);
});

// `ios-simulator` over a fake x86sim AppImage that keeps the phone's state in files.
const FAKE_X86SIM = `#!/bin/sh
s="$IOS_FAKE_STATE"
[ "$1" = --phone ] && shift 2
case "$1 $2" in
  "device list") [ -f "$s/device" ] && echo "device-a64-iphone  iPhone 18 Pro  iphone" ;;
  "device create") echo "$4" >"$s/device" ;;
  "device delete") rm -f "$s/device" "$s/on" ;;
  "start "*) touch "$s/on"; run="$IOS_FAKE_HOME/var/run-a64-iphone"; mkdir -p "$run"; sleep 300 >/dev/null 2>&1 & echo $! >"$run/mtlvk.pid"; echo "booting (pid $!)" ;;
  "stop "*) rm -f "$s/on"; kill "$(cat "$IOS_FAKE_HOME/var/run-a64-iphone/mtlvk.pid")" ;;
  "wait home") [ -f "$s/on" ] ;;
  "screenshot "*) echo png >"$2" ;;
  *) echo "fake: $*" ;;
esac
`;

function ios(args: string[], env: Record<string, string> = {}): Ran {
  const state = join(dir, 'state');
  mkdirSync(state, { recursive: true });
  const app = join(dir, 'x86sim.AppImage');
  executable(app, FAKE_X86SIM);
  mkdirSync(join(dir, 'x86sim', 'runtimes', 'rt'), { recursive: true });
  mkdirSync(join(dir, 'x86sim', 'applesim'), { recursive: true });
  return run(['bash', join(IMAGE, 'ios-simulator'), ...args], {
    PATH,
    HOME: dir,
    IOS_ENABLED: '1',
    IOS_RUNTIME: 'rt',
    IOS_X86SIM: app,
    IOS_X86SIM_HOME: join(dir, 'x86sim'),
    IOS_FAKE_STATE: state,
    IOS_FAKE_HOME: join(dir, 'x86sim'),
    XDG_RUNTIME_DIR: dir,
    ...env,
  });
}

test('ios-simulator is unavailable until the cluster, the AppImage, the runtime and applesim are there', () => {
  expect(ios(['available']).code).toBe(0);
  expect(ios(['available'], { IOS_ENABLED: '' }).stdout).toBe('');
  expect(ios(['status'], { IOS_ENABLED: '' }).stdout).toContain('iOS is turned off');
  expect(ios(['status'], { IOS_X86SIM: join(dir, 'none') }).stdout).toContain('x86sim is not installed');
  expect(ios(['status'], { IOS_RUNTIME: 'gone' }).stdout).toContain('runtime gone is missing');
  rmSync(join(dir, 'x86sim', 'applesim'), { recursive: true });
  const out = run(['bash', join(IMAGE, 'ios-simulator'), 'status'], {
    PATH,
    HOME: dir,
    IOS_ENABLED: '1',
    IOS_RUNTIME: 'rt',
    IOS_X86SIM: join(dir, 'x86sim.AppImage'),
    IOS_X86SIM_HOME: join(dir, 'x86sim'),
  });
  expect(out.stdout).toContain('applesim is missing');
  expect(out.code).toBe(0);
});

test('ios-simulator starts a phone, shows its state and stops it', () => {
  expect(ios(['status']).stdout.trim()).toBe('off');
  const started = ios(['start']);
  expect(started.code).toBe(0);
  expect(started.stdout).toContain('ready: iphone');
  expect(ios(['status']).stdout.trim()).toBe('running: iphone');
  expect(existsSync(join(dir, '.local', 'state', 'ios-used'))).toBe(true); // the reaper's mark
  expect(ios(['stop']).stdout.trim()).toBe('stopped');
  expect(ios(['status']).stdout.trim()).toBe('off');
});

test('ios-simulator takes a screenshot and passes other commands to x86sim', () => {
  const shot = join(dir, 'x.png');
  expect(ios(['screenshot', shot]).code).toBe(0);
  expect(readFileSync(shot, 'utf8')).toBe('png\n');
  expect(ios(['x86sim', 'tap', '1', '2']).stdout.trim()).toBe('fake: tap 1 2');
});

test('ios-simulator refuses to start when unavailable', () => {
  const out = ios(['start'], { IOS_ENABLED: '' });
  expect(out.code).toBe(1);
  expect(out.stderr).toContain('iOS simulator unavailable');
});
