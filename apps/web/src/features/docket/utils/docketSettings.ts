import type {
  EstimateScale as DocketEstimates,
  Pipeline as DocketPipeline,
  Status as DocketStatus,
  StatusRole as DocketRole,
  StatusType as DocketStatusType,
  Tools as DocketTools,
} from '@agentlab/core/docket';

import { HANDLE, HANDLE_RULE, ROLE_TYPE, STATUS_TYPES, statusListProblem } from '@agentlab/core/docket-rules';
import { plural } from '@agentlab/core/text-rules';

// The rules behind a board's settings and its companions: presets, the workflow's statuses, Linear's colours, handles
// and Docket's MCP tools. Docket refuses the same things; these say why before a save.

// Linear's colour picker; written without the '#' so the theme check reads them as data, not theme colours
const HUES: [string, string][] = [
  ['Grey', '95a2b3'],
  ['Light grey', 'bec2c8'],
  ['White', 'e2e2e2'],
  ['Blue', '4ea7fc'],
  ['Indigo', '5e6ad2'],
  ['Purple', 'bb87fc'],
  ['Cyan', '26b5ce'],
  ['Green', '4cb782'],
  ['Dark green', '0f783c'],
  ['Yellow', 'f2c94c'],
  ['Orange', 'f2994a'],
  ['Red', 'eb5757'],
];
export const PALETTE = HUES.map(([name, hex]) => ({ name, color: `#${hex}` }));
export const colorName = (c: string) => PALETTE.find((p) => p.color === c.toLowerCase())?.name ?? c;

export type Preset = 'careful' | 'balanced' | 'handsoff';
type PresetValues = Pick<DocketPipeline, 'start' | 'plans' | 'merge' | 'autoPickup'>;

export const PRESETS: Record<Preset, PresetValues> = {
  careful: { start: 'ask', plans: 'always', merge: 'ask', autoPickup: false },
  balanced: { start: 'auto', plans: 'risky', merge: 'ask', autoPickup: false },
  handsoff: { start: 'auto', plans: 'never', merge: 'low_risk', autoPickup: true },
};
export const PRESET_LABEL: Record<Preset | 'custom', string> = {
  careful: 'Careful',
  balanced: 'Balanced',
  handsoff: 'Hands-off',
  custom: 'Custom',
};
export const PRESET_ORDER: Preset[] = ['careful', 'balanced', 'handsoff'];

/** The preset these settings are, or 'custom' when they match none. */
export function presetOf(p: PresetValues): Preset | 'custom' {
  return (
    PRESET_ORDER.find(
      (k) =>
        PRESETS[k].start === p.start &&
        PRESETS[k].plans === p.plans &&
        PRESETS[k].merge === p.merge &&
        PRESETS[k].autoPickup === p.autoPickup,
    ) ?? 'custom'
  );
}

const START_WORDS = { auto: 'start on their own', ask: 'ask before they start' } as const;
const PLAN_WORDS = {
  always: 'ask about every plan',
  risky: 'ask about risky plans',
  never: 'plan on their own',
} as const;
const MERGE_WORDS = {
  ask: 'merge after your OK',
  low_risk: 'merge low-risk PRs themselves',
  never: 'never merge',
} as const;

/** What the settings mean, in one plain line. */
export function presetSummary(p: PresetValues): string {
  const pickup = p.autoPickup ? 'take Ready issues by themselves, ' : '';
  const line = `Agents ${pickup}${START_WORDS[p.start]}, ${PLAN_WORDS[p.plans]} and ${MERGE_WORDS[p.merge]}.`;
  return presetOf(p) === 'custom' ? `Custom: ${line.charAt(0).toLowerCase()}${line.slice(1)}` : line;
}

export const ESTIMATES: { value: DocketEstimates; label: string; help: string }[] = [
  { value: 'off', label: 'Off', help: 'No estimates' },
  { value: 'linear', label: 'Linear', help: '1, 2, 3, 4, 5' },
  { value: 'fibonacci', label: 'Fibonacci', help: '1, 2, 3, 5, 8' },
  { value: 'exponential', label: 'Exponential', help: '1, 2, 4, 8, 16' },
  { value: 'tshirt', label: 'T-shirt', help: 'XS, S, M, L, XL' },
];

export interface StatusRow {
  key: string; // the row's own key (a new status has no id until Docket gives it one)
  id: string;
  name: string;
  type: DocketStatusType;
  color: string;
  role: DocketRole | null;
  linear: string;
}

export const TYPE_NAME: Record<DocketStatusType, string> = {
  backlog: 'Backlog',
  unstarted: 'Unstarted',
  started: 'Started',
  completed: 'Completed',
  canceled: 'Canceled',
};
export const ROLE_TAG: Record<DocketRole, string> = {
  backlog: 'Backlog',
  ready: 'Agents start here',
  working: 'Agents work here',
  review: 'PR review',
  done: 'Done',
  canceled: 'Canceled',
};
const NEW_COLOR: Record<DocketStatusType, string> = {
  backlog: 'Light grey',
  unstarted: 'White',
  started: 'Yellow',
  completed: 'Indigo',
  canceled: 'Grey',
};

const byType = (rows: StatusRow[]) => STATUS_TYPES.flatMap((t) => rows.filter((r) => r.type === t));

export const rowsOf = (statuses: DocketStatus[]): StatusRow[] =>
  byType(
    [...statuses]
      .toSorted((a, b) => a.position - b.position)
      .map((s) => ({
        key: s.id,
        id: s.id,
        name: s.name,
        type: s.type,
        color: s.color,
        role: s.role,
        linear: s.linear,
      })),
  );

/** What Docket would refuse in these statuses ('' : nothing), by its own rules. */
export function statusProblem(rows: StatusRow[]): string {
  const p = statusListProblem(rows);
  if (!p) return '';
  switch (p.kind) {
    case 'unnamed':
      return 'Every status needs a name.';
    case 'color':
      return `${p.name}: pick a colour.`;
    case 'role-type':
      return `${p.name}: a ${TYPE_NAME[p.type].toLowerCase()} status can't be "${ROLE_TAG[p.role]}".`;
    case 'duplicate':
      return `Two statuses are called ${p.name}.`;
    case 'role-count':
      return `One ${TYPE_NAME[ROLE_TYPE[p.role]].toLowerCase()} status must be "${ROLE_TAG[p.role]}".`;
  }
}

/** The statuses a row's role can move to: those of the role's type without a role of their own. */
export const roleTargets = (rows: StatusRow[], key: string) => {
  const role = rows.find((r) => r.key === key)?.role;
  return role ? rows.filter((r) => r.type === ROLE_TYPE[role] && (r.key === key || !r.role)) : [];
};

/** Moves a role onto another status; refused (the rows unchanged) off its type or onto a status with a role. */
export function moveRole(rows: StatusRow[], role: DocketRole, toKey: string): StatusRow[] {
  const to = rows.find((r) => r.key === toKey);
  if (!to || to.type !== ROLE_TYPE[role] || (to.role && to.role !== role)) return rows;
  return rows.map((r) => (r.key === toKey ? { ...r, role } : r.role === role ? { ...r, role: null } : r));
}

/** Removes a status; one with a role stays. */
export const removeStatus = (rows: StatusRow[], key: string) =>
  rows.some((r) => r.key === key && r.role) ? rows : rows.filter((r) => r.key !== key);

/** Where a removed status's issues go, as Docket moves them: the first status of its type, else the backlog's. */
export function movesTo(rows: StatusRow[], key: string): StatusRow | undefined {
  const gone = rows.find((r) => r.key === key);
  const rest = rows.filter((r) => r.key !== key);
  return rest.find((r) => r.type === gone?.type) ?? rest.find((r) => r.role === 'backlog');
}

export function addStatus(rows: StatusRow[], type: DocketStatusType, key: string): StatusRow[] {
  const taken = new Set(rows.map((r) => r.name.trim().toLowerCase()));
  let name = 'New status';
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `New status ${n}`;
  const color = PALETTE.find((p) => p.name === NEW_COLOR[type])?.color ?? '';
  return byType([...rows, { key, id: '', name, type, color, role: null, linear: '' }]);
}

/** A type's statuses in a new order; the other types stay. */
export const reorder = (rows: StatusRow[], type: DocketStatusType, order: string[]) =>
  STATUS_TYPES.flatMap((t) =>
    t === type ? order.flatMap((k) => rows.filter((r) => r.key === k)) : rows.filter((r) => r.type === t),
  );

/** What set-statuses gets: the whole list in its order (a new status has no id: Docket makes one). */
export const statusesBody = (board: string, rows: StatusRow[]) => ({
  board,
  statuses: byType(rows).map(({ id, name, type, color, role, linear }) => ({
    ...(id ? { id } : {}),
    name: name.trim(),
    type,
    color,
    role,
    linear,
  })),
});

/** One of Docket's MCP tools, as the checklist shows it. */
export interface McpTool {
  id: string;
  label: string;
  help: string;
  writes: boolean;
}
export interface McpGroup {
  name: string;
  help: string;
  tools: McpTool[];
}

/** Docket's MCP tools in two groups, the reads then the writes (which change the board). */
export function toolCatalogue(mcp: Pick<DocketTools, 'tools'>): McpGroup[] {
  const tools = mcp.tools.map((t) => ({ id: t.name, label: t.title, help: t.description, writes: t.writes }));
  return [
    { name: 'Read', help: 'Look at issues and the board.', tools: tools.filter((t) => !t.writes) },
    { name: 'Write', help: 'These change the board.', tools: tools.filter((t) => t.writes) },
  ].filter((g) => g.tools.length);
}

const toolsOf = (groups: McpGroup[]) => groups.flatMap((g) => g.tools);

/** `tools` with `t` ticked or unticked, kept in the catalogue's order. */
export const toggledTool = (groups: McpGroup[], tools: string[], t: string) =>
  tools.includes(t)
    ? tools.filter((x) => x !== t)
    : toolsOf(groups)
        .map((x) => x.id)
        .filter((x) => x === t || tools.includes(x));

/** "5 tools, 2 that write", for a companion's line. */
export function toolSummary(groups: McpGroup[], tools: string[]): string {
  if (!tools.length) return 'No tools';
  const writes = toolsOf(groups).filter((t) => t.writes && tools.includes(t.id)).length;
  return `${plural(tools.length, 'tool')}${writes ? `, ${writes} that ${writes === 1 ? 'writes' : 'write'}` : ''}`;
}

/** What is wrong with a handle ('' : nothing), by the agent's rules: `taken` holds the agent's id, the owner's and
 * the other companions' handles. */
export function handleProblem(handle: string, taken: string[]): string {
  if (!handle) return 'Give it a handle.';
  if (!HANDLE.test(handle)) return HANDLE_RULE;
  if (taken.includes(handle)) return `@${handle} is taken.`;
  return '';
}

export interface PersonaDraft {
  name: string;
  handle: string;
  role: string;
  prompt: string;
  model: 'default' | 'fast';
  tools: string[];
  connectors: string[];
  color: string;
}

/** A new companion: it may read the board, and change nothing until it is given more. */
export const blankPersona = (groups: McpGroup[]): PersonaDraft => ({
  name: '',
  handle: '',
  role: '',
  prompt: '',
  model: 'default',
  tools: toolsOf(groups)
    .filter((t) => !t.writes)
    .map((t) => t.id),
  connectors: [],
  color: PALETTE[4]?.color ?? '',
});

/** What the agent's companions/save gets: the companion as written, with its id when it is an edit. */
export const personaBody = (f: PersonaDraft, id?: string) => ({
  ...(id ? { id } : {}),
  ...f,
  name: f.name.trim(),
  role: f.role.trim(),
});

export const PERSONA_TEMPLATES: { key: string; name: string; role: string; prompt: string }[] = [
  {
    key: 'QA',
    name: 'QA',
    role: 'Tests changes and finds what breaks',
    prompt: `You test changes like a careful QA engineer.
- Read the issue, its pull request and the code it touches.
- List what could break: edge cases, empty and huge inputs, errors, permissions, phones and slow networks.
- For anything you find, give exact steps, what you expected and what happened.
- Name the tests that are missing and sketch them.
- Be brief. If it looks right, say so in one line and name what you checked.`,
  },
  {
    key: 'Designer',
    name: 'Designer',
    role: 'Reviews UI and UX',
    prompt: `You review UI and UX like a product designer.
- Look at the screens and components the issue touches.
- Check hierarchy, spacing, wording, empty and error states, both themes and phone widths.
- Check accessibility: names on controls, focus, keyboard, contrast, touch targets.
- Suggest concrete changes, most important first, one line each.
- Don't redesign what works; point out what would confuse someone new.`,
  },
  {
    key: 'Release',
    name: 'Release',
    role: 'Prepares releases',
    prompt: `You prepare releases: changelog, version, checklist.
- Collect what changed since the last release from merged pull requests and closed issues.
- Write the changelog under Added, Changed and Fixed, in words a user understands.
- Propose the next version (semver) and say why.
- Write the release checklist: migrations, config and secret changes, docs, rollout and rollback.
- Flag anything risky or unfinished that should wait.`,
  },
];
