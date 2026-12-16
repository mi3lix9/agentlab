// The owner's companions, one record each in ~/.config/agent/companions.json: a name, an @handle, a role and prompt,
// a model, its Docket tools, the agent's connectors it may use, and optionally its chat-app bot (`container`, whose
// apps the host keeps in ~/.agentlab/companions.json). Without a bot it is only T3 chats on this agent, asked by
// @mention on Docket. The hub, the `companion` command and the /companion skill all edit this one record here; its
// Docket part (handle, name, tools, bot) is what the Docket service is told.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { deriveHandle, HANDLE, HANDLE_RULE, HEX_COLOR, localHandle, TOOLS, Tool } from '@agentlab/core/docket-model';
import { COMPANION_NAME } from '@agentlab/core/names';
import { CompanionInvalid } from '@/features/companions/errors.ts';
import { MODELS, type Companion, type CompanionInput } from '@agentlab/core/accounts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { readSettings, writeSetting } from '@/features/agent-settings/index.ts';
import { NAME as CONNECTOR } from '@/features/connectors/index.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { writeText } from '@/core/files.ts';

const LEGACY_SECONDS_BELOW = 100_000_000_000;

const invalid = (reason: string): CompanionInvalid => new CompanionInvalid({ reason });

// A stored record over the defaults, so one written by an older version always loads.
const Stored = z.object({
  id: z.string().catch(''),
  name: z.string().catch(''),
  handle: z.string().catch(''),
  role: z.string().catch(''),
  prompt: z.string().catch(''),
  model: z.enum(MODELS).catch('default'),
  tools: z.array(z.string()).catch([]),
  connectors: z.array(z.string()).catch([]),
  color: z.string().catch('#5e6ad2'),
  container: z.string().catch(''),
  // epoch ms; a record written before ms counted seconds, which no ms time since 1973 is as small as
  created: z
    .number()
    .catch(0)
    .transform((at) => (at > 0 && at < LEGACY_SECONDS_BELOW ? at * 1000 : at)),
});

export function list(ctx: Ctx): Companion[] {
  const got = readJsonLoose(ctx.paths.companions);
  if (!Array.isArray(got)) return [];
  return got.filter(isRecord).map((row) => {
    const s = Stored.parse(row);
    return { ...s, tools: TOOLS.filter((t) => s.tools.includes(t)) };
  });
}

function write(ctx: Ctx, rows: Companion[]): void {
  writeText(ctx.paths.companions, `${JSON.stringify(rows, null, 1)}\n`);
}

export function find(ctx: Ctx, ref: string): Companion | undefined {
  const key = ref.toLowerCase();
  return list(ctx).find((c) => c.id === key || c.handle === key);
}

// The record of the companion whose bot is container `name`.
export function ofContainer(ctx: Ctx, name: string): Companion | undefined {
  return name ? list(ctx).find((c) => c.container === name) : undefined;
}

// How the owner is @mentioned: their address's name (sam for sam@...), or 'owner'.
export function ownerHandle(owner: string): string {
  const name = localHandle(owner);
  return HANDLE.test(name) ? name : 'owner';
}

// Adds or changes a companion and returns it as kept. The handle is how it is @mentioned: unique, and never the
// agent's or the owner's.
export function save(ctx: Ctx, values: z.infer<typeof CompanionInput>): Companion {
  const rows = list(ctx);
  const old = values.id ? rows.find((c) => c.id === values.id) : undefined;
  if (values.id && !old) throw invalid('No such companion.');
  const p: Companion = old ?? {
    ...Stored.parse({}),
    tools: [],
    id: randomBytes(6).toString('hex'),
    created: ctx.now(),
  };
  const name = (values.name ?? p.name).split(/\s+/).filter(Boolean).join(' ').slice(0, 40);
  const handle = deriveHandle(values.handle || p.handle || name);
  if (!name) throw invalid('Give the companion a name.');
  if (!HANDLE.test(handle)) throw invalid(HANDLE_RULE);
  const taken = new Set([
    ...rows.filter((c) => c.id !== p.id).map((c) => c.handle),
    ctx.env.agentId.toLowerCase(),
    ownerHandle(ctx.env.owner),
  ]);
  if (taken.has(handle)) throw invalid(`@${handle} is taken.`);
  const tools = values.tools ?? p.tools;
  if (tools.some((t) => !Tool.safeParse(t).success)) throw invalid('Unknown tool.');
  const connectors = values.connectors ?? p.connectors;
  if (!connectors.every((c) => CONNECTOR.test(c))) throw invalid('Unknown connector.');
  const container = values.container ?? p.container;
  if (container && (!COMPANION_NAME.test(container) || rows.some((c) => c.container === container && c.id !== p.id))) {
    throw invalid('Not a companion bot of yours, or another companion has it.');
  }
  const model = values.model ?? p.model;
  if (model !== 'default' && model !== 'fast') throw invalid('The model is default or fast.');
  const color = values.color ?? p.color;
  if (!HEX_COLOR.test(color)) throw invalid('Not a colour.');
  const kept: Companion = {
    ...p,
    name,
    handle,
    role: (values.role ?? p.role).split(/\s+/).filter(Boolean).join(' ').slice(0, 120),
    prompt: (values.prompt ?? p.prompt).slice(0, 8000),
    model,
    tools: TOOLS.filter((t) => tools.includes(t)),
    connectors: [...new Set(connectors)].sort(),
    color,
    container,
  };
  write(ctx, old ? rows.map((c) => (c.id === kept.id ? kept : c)) : [...rows, kept]);
  return kept;
}

export function remove(ctx: Ctx, id: string): void {
  const rows = list(ctx);
  if (!rows.some((c) => c.id === id)) throw invalid('No such companion.');
  write(
    ctx,
    rows.filter((c) => c.id !== id),
  );
}

// The Docket tools of the agent's own chats (every tool until the owner narrows them).
export function ownTools(ctx: Ctx): Tool[] {
  const got = readSettings(ctx.paths.settings)['docket_tools'];
  if (!Array.isArray(got)) return [...TOOLS];
  return TOOLS.filter((t) => got.includes(t));
}

export function setOwnTools(ctx: Ctx, tools: string[]): void {
  if (tools.some((t) => !Tool.safeParse(t).success)) throw invalid('Unknown tool.');
  const kept = TOOLS.filter((t) => tools.includes(t));
  writeSetting(ctx.paths.settings, 'docket_tools', kept);
}

// The containers of this agent's companion bots, from the host's list of them (~/.agentlab/companions.json).
export function liveBots(ctx: Ctx): string[] {
  const live = readJsonLoose(ctx.paths.liveCompanions);
  return (Array.isArray(live) ? (live as unknown[]) : []).flatMap((x) => {
    const name = isRecord(x) ? x['name'] : undefined;
    return typeof name === 'string' && COMPANION_NAME.test(name) ? [name] : [];
  });
}

// Whether the owner has a companion bot on this agent, which can take a pull request as its GitHub App.
export function hasBot(ctx: Ctx): boolean {
  return liveBots(ctx).length > 0;
}

// After a channel gave companion `name` its bot on the host: its record (by handle) names that bot, as `companion`
// does, so the bridge finds the record by its container.
export function botMade(ctx: Ctx, name: string): void {
  const p = find(ctx, name) ?? ofContainer(ctx, name);
  if (p && !p.container) save(ctx, { id: p.id, container: name });
}
