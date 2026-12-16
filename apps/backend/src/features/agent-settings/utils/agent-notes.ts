// What per-start configuration (agent-config) writes, as pure text-to-text rules: Codex's browser tool entry, the managed
// block of CLAUDE.md / AGENTS.md, the models fill-in and rtk's config. The files themselves are the config service's.
import { LADDER_NOTE, TIERS, type ModelsView, type Resolved, type Tier } from '@agentlab/core/models';
import { join } from 'node:path';

export const INSTRUCTIONS = '/etc/agent/agent-instructions.md';
export const MODEL_TIERS = join('.config', 'agent', 'model-tiers.json'); // the tiers Accounts resolved (its models feature)
export const SKILLS = '/etc/agent/skills';
const BUILTIN_BEGIN = '# BEGIN agent-builtin (written by the container entrypoint on every start)';
export const ALREADY_TOLD = ['agent-environment', 'Your environment (agent:', 'Your environment (agent profile'];
// our span of CLAUDE.md / AGENTS.md; every byte outside it belongs to the agent
const BLOCK = /<!-- BEGIN agent-environment\b[^\n]*?-->(\r?\n)([\s\S]*?)<!-- END agent-environment -->/;
export const BLOCK_BEGIN = '<!-- BEGIN agent-environment (managed by agentlab; edits here are overwritten) -->';
export const BLOCK_END = '<!-- END agent-environment -->';
export const MANAGED = '.agentlab-managed'; // marks a skill folder as ours to replace
export const USAGE = `usage:
  agent-config codex <config.toml> <command>   register the browser tool in Codex's config
  agent-config notes <agent id>                environment notes for the agents
  agent-config rtk                             rtk's config (Pro hint and telemetry off); drops the old Codex hook
  agent-config skills                          install our skills for Claude Code and Codex
`;

// Codex's config with exactly one browser-tool entry; `codex mcp` rewrites can drop our markers, so every form goes.
export function codexWithBrowser(config: string, command: string): string {
  let text = config.replace(/\n?# BEGIN agent-builtin[\s\S]*?# END agent-builtin\n?/g, '\n');
  text = text.replace(/^\[mcp_servers\.playwright(\.[^\]]+)?\]\n(?:(?![[#])[^\n]*\n?)*/gm, '');
  text = text.replace(/^# (BEGIN|END) agent-builtin.*\n?/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n').trimEnd();
  if (!/^cli_auth_credentials_store/m.test(text)) text = `cli_auth_credentials_store = "file"\n${text}`; // no keyring
  const block =
    `${BUILTIN_BEGIN}\n[mcp_servers.playwright]\ncommand = "${command}"\nargs = []\n` +
    'env = { DISPLAY = ":99" }\nstartup_timeout_sec = 60\n# END agent-builtin\n';
  return `${text}\n\n${block}`;
}

// Keeps or drops each optional <!-- name --> ... <!-- /name --> section.
export function sections(text: string, keep: Record<string, boolean>): string {
  let out = text;
  for (const [name, on] of Object.entries(keep)) {
    if (!on) out = out.replace(new RegExp(`<!-- ${name} -->[\\s\\S]*?<!-- /${name} -->\\n?`, 'g'), '');
    out = out.replace(new RegExp(`<!-- /?${name} -->\\n?`, 'g'), '');
  }
  return out.trim();
}

// `text` with its managed block's content replaced by `body` (line endings kept); null when it has none.
export function refreshBlock(text: string, body: string): string | null {
  const m = BLOCK.exec(text);
  if (!m) return null;
  const nl = m[1] ?? '\n';
  const inner = body.replaceAll('\r\n', '\n').replaceAll('\n', nl);
  return text.slice(0, m.index) + BLOCK_BEGIN + nl + inner + nl + BLOCK_END + text.slice(m.index + m[0].length);
}

// Codex's hooks.json without the rtk hook older images registered (the wrappers in image/rtk-shims replaced it); the
// owner's other hooks stay. Throws on a file that isn't JSON, which is then left as it is.
export function codexWithoutRtkHook(current: string): string {
  if (!current.trim()) return current;
  const doc = JSON.parse(current) as { hooks?: { PreToolUse?: unknown } };
  const before = doc.hooks?.PreToolUse;
  if (!doc.hooks || !Array.isArray(before)) return current;
  const kept = before.filter((entry) => !JSON.stringify(entry).includes('rtk-hook codex'));
  if (kept.length === before.length) return current;
  const { PreToolUse: _dropped, ...others } = doc.hooks;
  const hooks = kept.length ? { ...others, PreToolUse: kept } : others;
  return `${JSON.stringify({ ...doc, hooks }, null, 2)}\n`;
}

// rtk's config with its Pro hint and telemetry off, other settings kept (a key already there is replaced in place,
// a missing section is added).
export function rtkConfig(current: string): string {
  let text = current;
  for (const [section, key, value] of [
    ['display', 'pro_hint', 'false'],
    ['telemetry', 'enabled', 'false'],
  ] as const) {
    const header = new RegExp(`^\\[${section}\\][^\\n]*\\n`, 'm');
    const body = new RegExp(`(^\\[${section}\\][^\\n]*\\n(?:(?!\\[)[^\\n]*\\n)*?)${key}[ \\t]*=[^\\n]*`, 'm');
    if (body.test(text)) text = text.replace(body, `$1${key} = ${value}`);
    else if (header.test(text)) text = text.replace(header, (h) => `${h}${key} = ${value}\n`);
    else text = `${text.trimEnd()}${text.trim() ? '\n\n' : ''}[${section}]\n${key} = ${value}\n`;
  }
  return text;
}

const TIER_USE: Record<Tier, string> = {
  quick: 'triage: sorting, classifying, short checks',
  standard: 'helpers and most tasks',
  deep: 'only where your owner asks, or standard asks for it with a reason',
};

// The tiers as the agent reads them: each one's model and its effort levels on its own provider.
export function modelNotes(view: ModelsView | undefined): string {
  const tiers: Resolved | null = view?.tiers ?? null;
  if (!tiers) {
    return 'Your tiers are not resolved yet (T3 has reported no models): ask T3 (`orchestrator_capabilities`) which models your provider offers; the strongest is the deep tier, the weakest the quick tier and the one between them the standard tier.';
  }
  const uses = view?.settings.uses;
  const lines = TIERS.map((tier) => {
    const c = tiers.tiers[tier];
    const effort = c.effort
      ? `; effort is the option \`${c.effort.option}\`: lowest \`${c.effort.levels[0]}\`, default \`${c.level ?? c.effort.default}\`, highest \`${c.effort.levels.at(-1)}\``
      : '';
    return `- **${tier}** (${TIER_USE[tier]}): model \`${c.model}\`${effort}`;
  });
  const head = `Your provider is \`${tiers.instance}\` (${tiers.driver}). Its tiers right now, from what T3 reports (they change when T3's models do):`;
  const tail = uses ? `\nHelpers run on the **${uses.helpers}** tier and triage on the **${uses.triage}** tier.` : '';
  const top = tiers.top
    ? `\nThe **top** model \`${tiers.top.model}\` has a limit of its own and is not a tier: use it only when your owner asks.`
    : '';
  return `${head}\n${lines.join('\n')}${top}${tail}\n${LADDER_NOTE}`;
}

export interface NotesOptions {
  android?: boolean;
  gpu?: boolean;
  ios?: boolean;
  companions?: readonly string[];
  instructions?: string;
}

// The skills' roots for Claude Code and Codex under a home (CODEX_HOME moves Codex's).
export function skillRoots(home: string, env: Record<string, string | undefined> = process.env): string[] {
  const codexHome = env['CODEX_HOME'] || join(home, '.codex');
  return [join(home, '.claude', 'skills'), join(codexHome, 'skills')];
}
