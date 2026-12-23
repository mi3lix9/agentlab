// The "Claude.ai connectors" switch, per agent (a switch on the hub's Sign-ins page, off by default): whether the agent's
// Claude Code lists the connectors of the owner's claude.ai account (Gmail, Drive, Slack and so on) next to agentlab's
// own. Off sets env.ENABLE_CLAUDEAI_MCP_SERVERS to "false" in ~/.claude/settings.json, which every new Claude session
// reads; on takes our value out. A value the owner set there themselves is left alone.
import type { Ctx } from '@/core/agent-ctx.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { readSettings, writeSetting } from '@/features/agent-settings/index.ts';
import { pathExists, writeText } from '@/core/files.ts';

export const VAR = 'ENABLE_CLAUDEAI_MCP_SERVERS';
export const OFF = 'false'; // the value that hides claude.ai's connectors
const SETTING = 'claudeai_connectors';

type Json = Record<string, unknown>;

// The agent's settings.json holds the switch; missing means off.
export function on(ctx: Ctx): boolean {
  return readSettings(ctx.paths.settings)[SETTING] === true;
}

// ~/.claude/settings.json with env.ENABLE_CLAUDEAI_MCP_SERVERS hiding the connectors (want off) or without our value
// (want on); undefined: no change (already right, or the owner set their own value).
export function claudeSettings(settings: unknown, want: boolean): Json | undefined {
  const out: Json = isRecord(settings) ? { ...settings } : {};
  const env: Json = isRecord(out['env']) ? { ...out['env'] } : {};
  const current = env[VAR];
  if (!want && current === undefined) env[VAR] = OFF;
  else if (want && current === OFF) delete env[VAR];
  else return undefined;
  if (Object.keys(env).length) out['env'] = env;
  else delete out['env'];
  return out;
}

// Claude Code's settings in line with the setting (the service does it at start too, so a new agent is off from its
// first run); '' or why not (a file we can't read is left alone).
export function apply(ctx: Ctx): string {
  const file = ctx.paths.claudeSettings;
  const current = pathExists(file) ? readJsonLoose(file) : {};
  if (current === undefined) return "Claude Code's settings file is not valid JSON, so it was left as it is.";
  const next = claudeSettings(current, on(ctx));
  if (next) writeText(file, `${JSON.stringify(next, null, 2)}\n`);
  return '';
}

// Saves the setting and puts it in Claude Code's settings; '' or what went wrong.
export function turn(ctx: Ctx, want: boolean): string {
  writeSetting(ctx.paths.settings, SETTING, want);
  return apply(ctx);
}
