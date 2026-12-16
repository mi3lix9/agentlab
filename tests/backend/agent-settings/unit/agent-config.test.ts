import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { AgentSettingsConfigService } from '#backend/src/features/agent-settings/index.ts';
import {
  BLOCK_BEGIN,
  codexWithBrowser,
  codexWithoutRtkHook,
  rtkConfig,
  MODEL_TIERS,
  type NotesOptions,
} from '#backend/src/features/agent-settings/utils/agent-notes.ts';
import { SETTINGS } from '#backend/src/features/agent-settings/utils/settings.ts';
import { names } from '#backend/src/features/companions/utils/live.ts';
import { DEFAULT_SETTINGS } from '@agentlab/core/models';
import { REPO } from '#tests/support/repo.ts';
import { CLAUDE, CODEX, tiersOf } from '#tests/support/t3-models.ts';

const config = Effect.runSync(
  Effect.service(AgentSettingsConfigService).pipe(Effect.provide(AgentSettingsConfigService.layer)),
);
const writeCodex = (path: string, command: string): void => {
  Effect.runSync(config.writeCodex(path, command));
};
const writeRtk = (home: string): void => {
  Effect.runSync(config.writeRtk(home));
};
const writeNotes = (agent: string, home: string, opts?: NotesOptions): void => {
  Effect.runSync(config.writeNotes(agent, home, opts));
};
const installSkills = (src: string, home: string, env?: Record<string, string | undefined>): string[] =>
  Effect.runSync(config.installSkills(src, home, env));
const tokenEfficiency = (home: string): boolean => Effect.runSync(config.tokenEfficiency(home));

const BROWSER = '/usr/local/bin/browser-mcp-lazy';
const IMAGE = join(REPO, 'image');
const SKILLS = join(IMAGE, 'skills');

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-config-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const toml = (text: string): Record<string, unknown> => Bun.TOML.parse(text) as Record<string, unknown>;
const file = (rel: string): string => join(home, rel);
const text = (rel: string): string => readFileSync(file(rel), 'utf8');
function put(rel: string, content: string): void {
  mkdirSync(join(file(rel), '..'), { recursive: true });
  writeFileSync(file(rel), content);
}

function instructions(content: string): NotesOptions {
  put('instructions.md', content);
  return { instructions: file('instructions.md') };
}

test('a fresh config gets file credentials and the browser tool', () => {
  const config = toml(codexWithBrowser('', BROWSER));
  expect(config['cli_auth_credentials_store']).toBe('file');
  expect((config['mcp_servers'] as Record<string, unknown>)['playwright']).toEqual({
    command: BROWSER,
    args: [],
    env: { DISPLAY: ':99' },
    startup_timeout_sec: 60,
  });
});

test('older entries are replaced and other blocks kept', () => {
  const old =
    'cli_auth_credentials_store = "file"\nmodel = "gpt-5"\n\n' +
    '[mcp_servers.playwright]\ncommand = "/old/playwright"\n\n' +
    '[mcp_servers.playwright.env]\nX = "1"\n\n' +
    '# BEGIN agent-connections (managed by the Accounts page; edits are overwritten)\n' +
    '[mcp_servers.linear]\ncommand = "mcp-remote"\n\n# END agent-connections\n';
  const once = codexWithBrowser(old, BROWSER);
  expect(codexWithBrowser(once, BROWSER)).toBe(once);
  const config = toml(once) as { model: string; mcp_servers: Record<string, { command: string }> };
  expect(config.model).toBe('gpt-5');
  expect(config.mcp_servers['linear']?.command).toBe('mcp-remote');
  expect(config.mcp_servers['playwright']?.command).toBe(BROWSER);
  expect(once.split('[mcp_servers.playwright]').length - 1).toBe(1);
  expect(once).toContain('BEGIN agent-connections');
});

test('a config the Python agent-config wrote is refreshed, not doubled', () => {
  const python =
    'cli_auth_credentials_store = "file"\nmodel = "o3"\n\n' +
    '# BEGIN agent-builtin (written by the container entrypoint on every start)\n[mcp_servers.playwright]\n' +
    'command = "/usr/local/bin/browser-mcp-lazy"\nargs = []\nenv = { DISPLAY = ":99" }\nstartup_timeout_sec = 60\n' +
    '# END agent-builtin\n';
  expect(codexWithBrowser(python, BROWSER)).toBe(python);
});

test('an invalid config is never written', () => {
  put('config.toml', 'this is = = not toml\n');
  expect(() => {
    writeCodex(file('config.toml'), BROWSER);
  }).toThrow();
  expect(text('config.toml')).toBe('this is = = not toml\n');
});

test('notes are told once and the agent files are kept', () => {
  const opts = instructions('Your environment (agent: {{AGENT_ID}})\n<!-- android -->\nAndroid\n<!-- /android -->\n');
  put('.claude/CLAUDE.md', '# my own memories\n');
  writeNotes('example', home, opts);
  writeNotes('example', home, opts);
  const claude = text('.claude/CLAUDE.md');
  expect(claude.startsWith('# my own memories\n')).toBe(true);
  expect(claude.split('@').length - 1).toBe(1);
  const agents = text('.codex/AGENTS.md');
  expect(agents.split('agent: example').length - 1).toBe(1);
  expect(agents).not.toContain('Android');
});

test('the companions section names them and is dropped without any', () => {
  const opts = instructions('a\n<!-- companions -->\nYours: {{COMPANIONS}}\n<!-- /companions -->\nb\n');
  writeNotes('example', home, { ...opts, companions: ['helper', 'scout'] });
  expect(text('.config/agent/environment.md')).toBe('a\nYours: helper, scout\nb\n');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('a\nb\n');
});

test('the notes name the companions the companion command lists', () => {
  const live = file('.agentlab/companions.json');
  expect(names(live)).toEqual([]); // the watcher hasn't written its list yet
  put('.agentlab/companions.json', '[{"name": "helper"}, {"name": "scout", "apps": []}]');
  expect(names(live)).toEqual(['helper', 'scout']);
});

test('the android section is kept only when enabled', () => {
  const opts = instructions('top\n<!-- android -->\nAndroid\n<!-- /android -->\nend\n');
  writeNotes('example', home, { ...opts, android: true });
  expect(text('.config/agent/environment.md')).toBe('top\nAndroid\nend\n');
});

test('an agent with the GPU is told so, the others keep "No GPU"', () => {
  const opts = instructions(
    'top\n<!-- no-gpu -->\nNo GPU\n<!-- /no-gpu -->\n<!-- gpu -->\nYour GPU\n<!-- /gpu -->\nend\n',
  );
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nNo GPU\nend\n');
  writeNotes('example', home, { ...opts, gpu: true });
  expect(text('.config/agent/environment.md')).toBe('top\nYour GPU\nend\n');
});

test('the ios section is kept only when enabled', () => {
  const opts = instructions('top\n<!-- ios -->\niOS\n<!-- /ios -->\nend\n');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nend\n');
  writeNotes('example', home, { ...opts, ios: true });
  expect(text('.config/agent/environment.md')).toBe('top\niOS\nend\n');
});

test('the code-mode section follows the owner setting the Accounts app writes', () => {
  const opts = instructions('top\n<!-- code-mode -->\nUse the code tool\n<!-- /code-mode -->\nend\n');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).not.toContain('code tool');
  put(SETTINGS, JSON.stringify({ code_mode: true }));
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nUse the code tool\nend\n');
  put(SETTINGS, JSON.stringify({ code_mode: false }));
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).not.toContain('code tool');
});

test('the code-index line is there unless the owner turned the code index off', () => {
  const opts = instructions('top\n<!-- code-index -->\nAsk codebase-memory\n<!-- /code-index -->\nend\n');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nAsk codebase-memory\nend\n');
  put(SETTINGS, JSON.stringify({ code_index: false }));
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nend\n');
  put(SETTINGS, JSON.stringify({ code_index: true, code_mode: false }));
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toContain('Ask codebase-memory');
});

test('the compressed-output line is there unless the owner turned token efficiency off', () => {
  const opts = instructions('top\n<!-- token-efficiency -->\nrtk bypass\n<!-- /token-efficiency -->\nend\n');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nrtk bypass\nend\n');
  expect(tokenEfficiency(home)).toBe(true);
  put(SETTINGS, JSON.stringify({ token_efficiency: false }));
  expect(tokenEfficiency(home)).toBe(false);
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nend\n');
});

test("Codex's hooks.json loses the old rtk hook, other hooks stay, and a file that isn't JSON is refused", () => {
  const old = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/rtk-hook codex' }] };
  const mine = { hooks: { Stop: [{ hooks: [] }], PreToolUse: [{ matcher: 'Edit', hooks: [] }] }, other: 1 };
  const withOld = { ...mine, hooks: { ...mine.hooks, PreToolUse: [...mine.hooks.PreToolUse, old] } };
  expect(JSON.parse(codexWithoutRtkHook(JSON.stringify(withOld)))).toEqual(mine);
  expect(JSON.parse(codexWithoutRtkHook(JSON.stringify({ hooks: { PreToolUse: [old] }, other: 1 })))).toEqual({
    hooks: {},
    other: 1,
  });
  const clean = JSON.stringify(mine);
  expect(codexWithoutRtkHook(clean)).toBe(clean);
  expect(codexWithoutRtkHook('')).toBe('');
  expect(() => codexWithoutRtkHook('not json')).toThrow();
});

test("rtk's config has the Pro hint and telemetry off, and the owner's other settings stay", () => {
  const fresh = toml(rtkConfig(''));
  expect(fresh).toEqual({ display: { pro_hint: false }, telemetry: { enabled: false } });
  const owned =
    '[display]\ncolors = false\npro_hint = true\n\n[telemetry]\nenabled = true\n\n[limits]\ngrep_max_results = 5\n';
  const fixed = toml(rtkConfig(owned));
  expect(fixed).toEqual({
    display: { colors: false, pro_hint: false },
    telemetry: { enabled: false },
    limits: { grep_max_results: 5 },
  });
  expect(rtkConfig(rtkConfig(owned))).toBe(rtkConfig(owned));
  expect(toml(rtkConfig('[display]\ncolors = true\n'))).toEqual({
    display: { colors: true, pro_hint: false },
    telemetry: { enabled: false },
  });
});

test("writeRtk writes rtk's config, drops the old Codex hook and a second run changes nothing", () => {
  const old = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/rtk-hook codex' }] };
  put('.codex/hooks.json', JSON.stringify({ hooks: { PreToolUse: [old] } }));
  writeRtk(home);
  expect(JSON.parse(text('.codex/hooks.json'))).toEqual({ hooks: {} });
  const hooks = text('.codex/hooks.json');
  const config = text('.config/rtk/config.toml');
  writeRtk(home);
  expect(text('.codex/hooks.json')).toBe(hooks);
  expect(text('.config/rtk/config.toml')).toBe(config);
  put('.codex/hooks.json', 'not json');
  expect(() => {
    writeRtk(home);
  }).toThrow();
  expect(text('.codex/hooks.json')).toBe('not json');
});

const TIERED =
  'top\n<!-- token-efficiency -->\nTiers:\n{{MODELS}}\n<!-- /token-efficiency -->\n<!-- no-token-efficiency -->\nOwn model\n<!-- /no-token-efficiency -->\nend\n';

test('the models fill-in names each tier of the provider with its model and effort levels, and follows what T3 reports', () => {
  const opts = instructions(TIERED);
  put(MODEL_TIERS, JSON.stringify({ tiers: tiersOf(CLAUDE), settings: DEFAULT_SETTINGS }));
  writeNotes('example', home, opts);
  const claude = text('.config/agent/environment.md');
  expect(claude).toContain('- **quick** (triage: sorting, classifying, short checks): model `claude-haiku-5-5`');
  expect(claude).toContain('- **standard** (helpers and most tasks): model `claude-sonnet-5-5`');
  expect(claude).toContain('effort is the option `effort`: lowest `low`, default `high`, highest `max`');
  expect(claude).toContain('Helpers run on the **standard** tier and triage on the **quick** tier.');
  expect(claude).toContain(
    '- **deep** (only where your owner asks, or standard asks for it with a reason): model `claude-opus-5-5`',
  );
  expect(claude).toContain(
    'The **top** model `claude-fable-5-2` has a limit of its own and is not a tier: use it only when your owner asks.',
  );
  expect(claude).toContain('Only standard can ask for deep, with a reason; only deep can ask the top model');
  expect(claude).not.toContain('Own model');
  // the manifest changes and the default provider is Codex: the same instructions name its models and option
  put(MODEL_TIERS, JSON.stringify({ tiers: tiersOf(CODEX), settings: DEFAULT_SETTINGS }));
  writeNotes('example', home, opts);
  const codex = text('.config/agent/environment.md');
  expect(codex).toContain(`model \`${tiersOf(CODEX).tiers.deep.model}\`; effort is the option \`reasoningEffort\``);
  expect(codex).not.toContain('claude-');
});

test('the models section says helpers use the own model when Token efficiency mode is off', () => {
  const opts = instructions(TIERED);
  put(MODEL_TIERS, JSON.stringify({ tiers: tiersOf(CLAUDE), settings: DEFAULT_SETTINGS }));
  put(SETTINGS, JSON.stringify({ token_efficiency: false }));
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe('top\nOwn model\nend\n');
});

test('with no tiers resolved yet the notes say how to find them, and efficiency is on', () => {
  const opts = instructions(TIERED);
  writeNotes('example', home, opts);
  const notes = text('.config/agent/environment.md');
  expect(notes).toContain('orchestrator_capabilities');
  expect(notes).not.toContain('Own model');
  put(MODEL_TIERS, 'not json');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toContain('orchestrator_capabilities');
});

const OLD_BEGIN = '<!-- BEGIN agent-environment (managed by the container; edits here are overwritten) -->';
const OLD_END = '<!-- END agent-environment -->';

test.each([
  ['', '\n# my memories\n- likes tabs\n', '\n'],
  ['# notes first\r\n', '\r\nmine\r\n', '\r\n'],
  ['', '\nno trailing newline', '\n'],
])('only the marked block is replaced (%#)', (before, after, nl) => {
  const opts = instructions('Current notes for {{AGENT_ID}}\nsecond line\n');
  const stale = [OLD_BEGIN, 'stale line 1', 'stale line 2', OLD_END].join(nl);
  for (const rel of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) put(rel, before + stale + after);
  writeNotes('example', home, opts);
  writeNotes('example', home, opts);
  for (const [rel, body] of [
    ['.claude/CLAUDE.md', `@${home}/.config/agent/environment.md`],
    ['.codex/AGENTS.md', `Current notes for example${nl}second line`],
  ] as const) {
    const data = text(rel);
    expect(data.startsWith(before) && data.endsWith(after)).toBe(true);
    expect(data.slice(before.length, data.length - after.length)).toBe([BLOCK_BEGIN, body, OLD_END].join(nl));
    expect(data).not.toContain('stale');
  }
});

test('a file without a complete block is left alone', () => {
  const opts = instructions('Current notes\n');
  const half = `mine\n${OLD_BEGIN}\nno end marker\n`;
  put('.claude/CLAUDE.md', half);
  writeNotes('example', home, opts);
  expect(text('.claude/CLAUDE.md')).toBe(half);
});

test('a file that is not UTF-8 is never touched', () => {
  const opts = instructions('Current notes\n');
  mkdirSync(file('.claude'), { recursive: true });
  writeFileSync(file('.claude/CLAUDE.md'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  writeNotes('example', home, opts);
  expect([...readFileSync(file('.claude/CLAUDE.md'))]).toEqual([0xff, 0xfe, 0x00, 0x41]);
});

test("a file's byte order mark stays where the agent put it", () => {
  const opts = instructions('Current notes\n');
  put('.codex/AGENTS.md', `﻿mine\n${BLOCK_BEGIN}\nstale\n<!-- END agent-environment -->\n`);
  writeNotes('example', home, opts);
  expect(text('.codex/AGENTS.md')).toBe(`﻿mine\n${BLOCK_BEGIN}\nCurrent notes\n<!-- END agent-environment -->\n`);
});

test('a new file gets a marked block it can refresh later', () => {
  writeNotes('example', home, instructions('v1\n'));
  const agents = '.codex/AGENTS.md';
  put(agents, `${text(agents)}\n# the agent wrote this\n`);
  writeNotes('example', home, instructions('v2\n'));
  const got = text(agents);
  expect(got).toContain('v2');
  expect(got).not.toContain('v1');
  expect(got.endsWith('\n# the agent wrote this\n')).toBe(true);
});

test("the owner's notes reach Claude and Codex", () => {
  const opts = instructions('Your environment\n');
  put('.config/agent/notes.md', '- `work-mail search "<query>"`: my work email, read-only.\n');
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).toBe(
    'Your environment\n\n## From your owner\n\n- `work-mail search "<query>"`: my work email, read-only.\n',
  );
  expect(text('.codex/AGENTS.md')).toContain('work-mail');
  unlinkSync(file('.config/agent/notes.md')); // gone again: so is the section
  writeNotes('example', home, opts);
  expect(text('.config/agent/environment.md')).not.toContain('From your owner');
});

test('every skill has a name and a description only', () => {
  for (const name of readdirSync(SKILLS)) {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8'))?.[1] ?? '';
    const keys = new Map(
      front.split('\n').map((line) => [line.split(':', 1)[0] ?? '', line.slice(line.indexOf(':') + 1)]),
    );
    expect([...keys.keys()].toSorted()).toEqual(['description', 'name']); // Codex rejects other keys
    expect(keys.get('name')?.trim()).toBe(name);
  }
});

test('skills are installed for both CLIs and replaced on each start', () => {
  expect(installSkills(SKILLS, home, {})).toEqual([]);
  for (const root of ['.claude/skills', '.codex/skills']) {
    expect(existsSync(file(`${root}/companion/SKILL.md`))).toBe(true);
    expect(existsSync(file(`${root}/companion/.agentlab-managed`))).toBe(true);
    put(`${root}/companion/stale.md`, 'old');
  }
  installSkills(SKILLS, home, {});
  expect(existsSync(file('.claude/skills/companion/stale.md'))).toBe(false);
});

test("someone else's skill and other skills are left alone", () => {
  const env = { CODEX_HOME: file('codex-home') };
  put('.claude/skills/companion/SKILL.md', 'my own');
  mkdirSync(file('.claude/skills/other'));
  expect(installSkills(SKILLS, home, env)).toEqual([file('.claude/skills/companion')]);
  expect(text('.claude/skills/companion/SKILL.md')).toBe('my own');
  expect(existsSync(file('.claude/skills/other'))).toBe(true);
  expect(existsSync(file('codex-home/skills/companion/SKILL.md'))).toBe(true);
});
