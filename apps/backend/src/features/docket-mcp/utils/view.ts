// How the Docket MCP tools show issues to a model: compact JSON with empty fields left out, times as ISO minutes,
// people by name and handle (never an email), and only what the calling agent may read.
import { slugify } from '@agentlab/core/text-rules';
import { hubUrls, type ClusterJson } from '@agentlab/platform/cluster';
import type { AgentWho } from '@/features/boards/index.ts';
import type { CommentView } from '@/features/comments/index.ts';
import type { LinkRow, RefView, RelationView } from '@/features/issues/index.ts';
import type { RunRow } from '@/features/runs/index.ts';

export const PRIORITY_NAMES = ['none', 'urgent', 'high', 'medium', 'low'] as const;

export type Out = Record<string, unknown>;

// Leaves out undefined, null, '', [] and {} so a model reads only what is there.
export function tidy(value: Out): Out {
  const out: Out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) ? !v.length : typeof v === 'object' && !Object.keys(v).length) continue;
    out[k] = v;
  }
  return out;
}

export function when(ms: number): string {
  return ms ? new Date(ms).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z') : '';
}

// A hub page as people reach it: its published port on the short tailnet name, else hub_domain over HTTPS.
export function hubLink(cluster: ClusterJson, path: string): string {
  return `${hubUrls(cluster).url}${path}`;
}

export function refOut(r: RefView): Out {
  return tidy({
    identifier: r.identifier,
    title: r.title,
    status: r.state,
    closed: r.closed,
    linear_only: r.issue ? undefined : true,
  });
}

// Relation types as Linear names them, in the order a model should read them.
const GROUPS = [
  ['blocked_by', 'blocked_by'],
  ['blocks', 'blocks'],
  ['related', 'related'],
  ['duplicate', 'duplicate_of'],
  ['duplicated_by', 'duplicated_by'],
] as const;

// Relations grouped as Linear shows them, each end with its status.
export function relationGroupsOf(all: RelationView[]): Out {
  const out: Out = {};
  for (const [type, group] of GROUPS) out[group] = all.filter((r) => r.type === type).map(refOut);
  return tidy(out);
}

function commentOut(c: CommentView, mine: (c: CommentView) => boolean): Out {
  const reactions: Record<string, string[]> = {};
  for (const r of c.reactions) reactions[r.emoji] = r.people;
  return tidy({
    id: c.id,
    author: c.authorName,
    at: when(c.created),
    edited: c.edited ? when(c.edited) : '',
    body: c.deleted ? '(deleted)' : c.body,
    reactions: Object.keys(reactions).length ? reactions : null,
    yours: mine(c) || undefined,
    from_linear: c.linear || undefined,
  });
}

// An issue's comment threads, oldest first, each a first comment with its replies; `limit` keeps the newest threads.
export function threadsOf(all: CommentView[], who: AgentWho, limit: number, offset = 0) {
  const mine = (c: CommentView) => c.author.kind === 'agent' && c.author.agent === who.agent;
  const roots = all.filter((c) => !c.parent);
  const end = Math.max(0, roots.length - offset);
  const start = Math.max(0, end - limit);
  const shown = roots.slice(start, end).map((root) => ({
    ...commentOut(root, mine),
    ...tidy({
      resolved: root.resolved ? { at: when(root.resolved), by: root.resolvedBy } : null,
      replies: all.filter((c) => c.parent === root.id).map((c) => commentOut(c, mine)),
    }),
  }));
  return { threads: shown, older: start, comments: all.filter((c) => !c.deleted).length };
}

const FIELD: Record<string, string> = { body: 'description', due: 'due date' };
const SKIPPED = new Set(['commented', 'comment_deleted', 'reordered']); // comments are in the threads
const RELATED: Record<string, string> = {
  blocks: 'as blocking',
  blocked_by: 'as blocked by',
  related: 'as related to',
  duplicate: 'as a duplicate of',
  duplicated_by: 'as duplicated by',
};

// One history entry in a line, as the hub's timeline says it: "moved it from Backlog to Ready".
function said(h: { kind: string; from: string; to: string; detail: string }): string {
  const plain = (s: string) => s.replace(/_/g, ' ');
  switch (h.kind) {
    case 'created':
      return `created it${h.to ? ` in ${h.to}` : ''}`;
    case 'moved':
      return h.from ? `moved it from ${h.from} to ${h.to}` : `moved it to ${h.to}`;
    case 'moved_board':
      return `moved it to another board: ${h.from} is now ${h.to}`;
    case 'edited': {
      const field = FIELD[h.detail] ?? h.detail;
      if (h.detail === 'body') return 'changed the description';
      if (h.detail === 'priority') return `set the priority to ${PRIORITY_NAMES[Number(h.to)] ?? h.to}`;
      if (h.from && h.to) return `changed the ${field} from ${h.from} to ${h.to}`;
      return h.to ? `set the ${field} to ${h.to}` : `cleared the ${field}${h.from ? ` (was ${h.from})` : ''}`;
    }
    case 'related':
      return `marked it ${RELATED[h.from] ?? plain(h.from)} ${h.to}`;
    case 'unrelated':
      return `removed the relation ${plain(h.from)} ${h.to}`;
    case 'linked':
      return `linked ${h.to}${h.detail && h.detail !== h.to ? ` (${h.detail})` : ''}`;
    case 'unlinked':
      return `removed the link ${h.from}`;
    case 'stage':
      return `run: ${h.to || 'idle'}${h.detail ? `: ${h.detail}` : ''}`;
    default: {
      const what = [plain(h.kind), h.detail].filter(Boolean).join(': ');
      return h.from || h.to ? `${what} (${h.from || '—'} → ${h.to || '—'})` : what;
    }
  }
}

interface Entry {
  at: number;
  by: string;
  kind: string;
  from: string;
  to: string;
  detail: string;
}

// The history's newest entries as lines; `shown` names a person or a project the way the hub shows it.
export function activityOut(
  history: readonly Entry[],
  limit: number,
  shown: (value: string, field: string) => string,
): Out[] {
  return history
    .filter((h) => !SKIPPED.has(h.kind))
    .slice(0, limit)
    .map((h) => ({
      at: when(h.at),
      by: h.by,
      what: said({ ...h, from: shown(h.from, h.detail), to: shown(h.to, h.detail) }),
    }));
}

// Whether a history value is a person (an address), whom the hub shows by name.
export const isAddress = (value: string): boolean => /^[^@\s]+@[^@\s]+$/.test(value);

// An issue's links, each with whom added it by name, and its run's pull request when no link holds it.
export function linksOut(links: readonly (LinkRow & { byName: string })[], run: RunRow | undefined): Out[] {
  const out = links.map((l) =>
    tidy({
      id: l.id,
      title: l.title,
      url: l.url,
      pr: l.pr ? `${l.pr.repo}#${l.pr.number} ${l.pr.state}`.trim() : '',
      by: l.byName,
    }),
  );
  if (run?.pr && !out.some((l) => l['url'] === run.pr?.url)) {
    out.push({
      title: `${run.pr.repo}#${run.pr.number}`,
      url: run.pr.url,
      pr: `${run.pr.repo}#${run.pr.number} (its run's)`,
    });
  }
  return out;
}

export interface WholeOpts {
  comments: number;
  history: number;
}

// Linear's git branch name: who/eng-12-the-title.
export function branchName(who: AgentWho, ident: string, title: string): string {
  const slug = slugify(title, 50);
  return `${who.agent}/${[ident.toLowerCase(), slug].filter(Boolean).join('-')}`;
}
