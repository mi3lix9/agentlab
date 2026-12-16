import type { Status as DocketStatus, Tools as DocketTools } from '@agentlab/core/docket';
import { deriveHandle } from '@agentlab/core/docket-rules';
import {
  addStatus,
  handleProblem,
  moveRole,
  movesTo,
  personaBody,
  PRESETS,
  presetOf,
  presetSummary,
  removeStatus,
  roleTargets,
  rowsOf,
  statusesBody,
  statusProblem,
  toolCatalogue,
  toolSummary,
} from '@/features/docket/utils/docketSettings';

const status = (
  id: string,
  name: string,
  type: DocketStatus['type'],
  role: DocketStatus['role'] = null,
): DocketStatus & { count: number } => ({
  id,
  name,
  type,
  role,
  color: '#bec2c8',
  position: 0,
  linear: '',
  count: id === 'qa' ? 3 : 0,
});

const rows = rowsOf([
  status('backlog', 'Backlog', 'backlog', 'backlog'),
  status('ready', 'Ready', 'unstarted', 'ready'),
  status('working', 'Working', 'started', 'working'),
  status('qa', 'QA', 'started'),
  status('review', 'Review', 'started', 'review'),
  status('done', 'Done', 'completed', 'done'),
  status('canceled', 'Canceled', 'canceled', 'canceled'),
]);

describe('the statuses rules', () => {
  it('accepts the defaults and names what Docket would refuse', () => {
    expect(statusProblem(rows)).toBe('');
    expect(statusProblem(rows.map((r) => (r.key === 'qa' ? { ...r, name: 'working' } : r)))).toBe(
      'Two statuses are called working.',
    );
    expect(statusProblem(rows.map((r) => (r.key === 'qa' ? { ...r, name: ' ' } : r)))).toBe(
      'Every status needs a name.',
    );
    expect(statusProblem(rows.map((r) => (r.key === 'ready' ? { ...r, role: null } : r)))).toMatch(/Agents start here/);
    expect(statusProblem(rows.map((r) => (r.key === 'done' ? { ...r, role: 'working' as const } : r)))).toMatch(
      /completed status/,
    );
  });

  it('never deletes a status with a role', () => {
    expect(removeStatus(rows, 'working')).toBe(rows);
    expect(removeStatus(rows, 'qa').map((r) => r.key)).not.toContain('qa');
  });

  it('moves a role only to a free status of its type', () => {
    expect(roleTargets(rows, 'working').map((r) => r.key)).toEqual(['working', 'qa']);
    expect(roleTargets(rows, 'qa')).toEqual([]);
    const moved = moveRole(rows, 'working', 'qa');
    expect(moved.find((r) => r.key === 'qa')?.role).toBe('working');
    expect(moved.find((r) => r.key === 'working')?.role).toBeNull();
    expect(statusProblem(moved)).toBe('');
    expect(moveRole(rows, 'working', 'done')).toBe(rows);
    expect(moveRole(rows, 'working', 'review')).toBe(rows);
  });

  it('says where a removed status issues go, and sends the whole list by type', () => {
    expect(movesTo(rows, 'qa')?.name).toBe('Working');
    const added = addStatus(rows, 'backlog', 'new-1');
    expect(added.map((r) => r.key).slice(0, 2)).toEqual(['backlog', 'new-1']);
    const body = statusesBody('b1', added);
    expect(body.board).toBe('b1');
    expect(body.statuses[0]).toMatchObject({ id: 'backlog' });
    // a new status has no id yet: Docket makes one
    expect(body.statuses[1]).not.toHaveProperty('id');
    expect(body.statuses[1]).toMatchObject({ name: 'New status', type: 'backlog', role: null, linear: '' });
    expect(statusProblem(addStatus(added, 'started', 'new-2'))).toBe('');
  });
});

describe('how much agents do on their own', () => {
  it('names each preset from its settings, and Custom when they match none', () => {
    expect(presetOf(PRESETS.careful)).toBe('careful');
    expect(presetOf(PRESETS.balanced)).toBe('balanced');
    expect(presetOf(PRESETS.handsoff)).toBe('handsoff');
    // Balanced's three settings with pickup on are not Balanced: pickup is part of every preset
    expect(presetOf({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: true })).toBe('custom');
    expect(presetOf({ start: 'auto', plans: 'always', merge: 'ask', autoPickup: false })).toBe('custom');
    expect(presetOf({ start: 'ask', plans: 'never', merge: 'never', autoPickup: false })).toBe('custom');
  });

  it('gives each preset its four settings, and says them in one line', () => {
    expect(PRESETS.careful).toEqual({ start: 'ask', plans: 'always', merge: 'ask', autoPickup: false });
    expect(PRESETS.balanced).toEqual({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: false });
    expect(PRESETS.handsoff).toEqual({ start: 'auto', plans: 'never', merge: 'low_risk', autoPickup: true });
    expect(presetSummary(PRESETS.balanced)).toBe(
      'Agents start on their own, ask about risky plans and merge after your OK.',
    );
    expect(presetSummary({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: true })).toBe(
      'Custom: agents take Ready issues by themselves, start on their own, ask about risky plans and merge after your OK.',
    );
  });
});

const tool = (name: DocketTools['tools'][number]['name'], title: string, writes: boolean) => ({
  name,
  title,
  description: `${title}, said longer`,
  writes,
});
const TOOLS: Pick<DocketTools, 'tools'> = {
  tools: [
    tool('search_issues', 'Search issues', false),
    tool('get_issue', 'Read an issue', false),
    tool('update_issue', "Change an issue's fields", true),
    tool('move_issue', 'Move an issue', true),
    tool('create_sub_issue', 'Create a sub-issue', true),
  ],
};

describe('companion handles', () => {
  it('derives a handle from the name, starting with a letter', () => {
    expect(deriveHandle('QA')).toBe('qa');
    expect(deriveHandle('  Release Bot ')).toBe('release-bot');
    expect(deriveHandle('2nd Désigner!')).toBe('nd-dsigner');
    expect(deriveHandle('x'.repeat(40))).toHaveLength(30);
  });

  it('checks a handle by the agent rules', () => {
    expect(handleProblem('', [])).toBe('Give it a handle.');
    expect(handleProblem('q', [])).toMatch(/2 to 30/);
    expect(handleProblem('9qa', [])).toMatch(/starting with a letter/);
    expect(handleProblem('qa', ['admin', 'qa'])).toBe('@qa is taken.');
    expect(handleProblem('qa_2-b', ['admin'])).toBe('');
  });

  it('sends the id only when editing', () => {
    const f = {
      name: ' QA ',
      handle: 'qa',
      role: '',
      prompt: 'p',
      model: 'fast' as const,
      tools: [],
      connectors: [],
      color: '#5e6ad2',
    };
    expect(personaBody(f)).toEqual({ ...f, name: 'QA' });
    expect(personaBody(f, 'abc')).toMatchObject({ id: 'abc', name: 'QA' });
  });
});

describe('the MCP tools a companion may use', () => {
  it('lists the reads, then the writes that change the board, and counts what is ticked', () => {
    const groups = toolCatalogue(TOOLS);
    expect(groups.map((g) => [g.name, g.tools.map((t) => t.id)])).toEqual([
      ['Read', ['search_issues', 'get_issue']],
      ['Write', ['update_issue', 'move_issue', 'create_sub_issue']],
    ]);
    expect(toolCatalogue({ tools: [] })).toEqual([]);
    expect(toolSummary(groups, [])).toBe('No tools');
    expect(toolSummary(groups, ['get_issue', 'move_issue', 'update_issue'])).toBe('3 tools, 2 that write');
  });
});
