// An issue as the service works with it, mapped from and to its columns and child tables: the only place that knows how
// an issue's assignee, pending start, labels, cycle, milestone and due day are stored. Reading and writing them is the
// repository's.
import type { Actor } from '@agentlab/core/docket-model';
import type { PendingStart } from '@/features/issues/schema.ts';
import { linkOf, LINK_KEYS, type IssueLink } from './linear.ts';
import type { IssueColumns, IssueRow, IssueValues, Joined } from './types.ts';

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function dueMs(due: string): number | null {
  const m = DAY.exec(due);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

const dueOf = (ms: number | null): string => (ms === null ? '' : new Date(ms).toISOString().slice(0, 10));

function assigneeOf(c: IssueColumns): Actor | null {
  if (c.assigneeKind === 'person') return { kind: 'person', email: c.assigneePerson };
  if (c.assigneeKind !== 'agent') return null;
  return c.assigneeCompanion
    ? { kind: 'agent', agent: c.assigneeAgent, companion: c.assigneeCompanion }
    : { kind: 'agent', agent: c.assigneeAgent };
}

function startOf(c: IssueColumns): PendingStart | null {
  if (!c.startState) return null;
  const start: PendingStart = { state: c.startState, by: c.startBy, at: c.startMs, why: c.startWhy };
  return c.startAbout ? { ...start, about: { reason: c.startAbout, who: c.startAboutWho } } : start;
}

// The columns an issue keeps as they are.
const PLAIN = [
  'board',
  'number',
  'title',
  'body',
  'status',
  'position',
  'priority',
  'estimate',
  'creator',
  'part',
  'approved',
  'archived',
  'created',
  'updated',
  'entered',
] as const satisfies readonly (keyof IssueColumns & keyof IssueRow)[];
type Plain = Pick<IssueColumns, (typeof PLAIN)[number]>;

// The plain values `from` holds (those it leaves undefined left out).
function plainOf(from: Partial<Plain>): Partial<Plain> {
  const out: Partial<Plain> = {};
  for (const key of PLAIN) if (from[key] !== undefined) Object.assign(out, { [key]: from[key] });
  return out;
}

// The issue a joined row and its labels' names make.
export function issueOf(row: Joined, names: string[]): IssueRow {
  const i = row.issue;
  const c = row.cycle;
  const m = row.milestone;
  return {
    ...(plainOf(i) as Plain),
    ...linkOf(row.link),
    id: i.id,
    project: i.project ?? '',
    due: dueOf(i.dueMs),
    parent: i.parent ?? '',
    assignee: assigneeOf(row.issue),
    start: startOf(row.issue),
    labels: names,
    cycle: c
      ? {
          id: c.linearId,
          number: c.number,
          name: c.name,
          starts: new Date(c.startsMs).toISOString(),
          ends: new Date(c.endsMs).toISOString(),
        }
      : null,
    milestone: m ? { id: m.linearId, name: m.name } : null,
  };
}

// The columns of the values that are columns of issues; labels, cycle and milestone are written on their own.
export function columnsOf(v: IssueValues): Partial<IssueColumns> {
  const { project, due, parent, assignee, start } = v;
  const out: Partial<IssueColumns> = plainOf(v);
  if (project !== undefined) out.project = project || null;
  if (due !== undefined) out.dueMs = dueMs(due);
  if (parent !== undefined) out.parent = parent || null;
  if (assignee !== undefined) {
    out.assigneeKind = assignee?.kind ?? '';
    out.assigneePerson = assignee?.kind === 'person' ? assignee.email : '';
    out.assigneeAgent = assignee?.kind === 'agent' ? assignee.agent : '';
    out.assigneeCompanion = assignee?.kind === 'agent' ? (assignee.companion ?? '') : '';
  }
  if (start !== undefined) {
    out.startState = start?.state ?? '';
    out.startBy = start?.by ?? '';
    out.startMs = start?.at ?? 0;
    out.startWhy = start?.why ?? '';
    out.startAbout = start?.about?.reason ?? '';
    out.startAboutWho = start?.about?.who ?? '';
  }
  return out;
}

// The values of the Linear link the issue's values hold (those left undefined left out).
export function linkValues(from: IssueValues): Partial<IssueLink> {
  const out: Partial<IssueLink> = {};
  for (const key of LINK_KEYS) if (from[key] !== undefined) Object.assign(out, { [key]: from[key] });
  return out;
}

// Labels' names in the order people read them.
export const byName = (a: string, b: string): number => a.toLowerCase().localeCompare(b.toLowerCase());
