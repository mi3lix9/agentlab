// How Linear's GraphQL answers read as Docket's shapes: the fields asked for, and each answer mapped.
import {
  AuthenticationLinearError,
  ForbiddenLinearError,
  InternalLinearError,
  LinearError,
  NetworkLinearError,
  RatelimitedLinearError,
} from '@linear/sdk';
import { emailKey } from '@agentlab/core/person-rules';
import type { LinearPerson } from '@/features/boards/index.ts';
import { githubPr, prOf, type LinearRef } from '@/features/issues/index.ts';
import type { LinearHistoryRow, LinearIssue, LinearStateChange } from './types.ts';

const REF = 'id identifier title url state { name type }';
export const PERSON = 'id name email avatarUrl';
export const ISSUE = `id identifier url title description priority estimate dueDate updatedAt archivedAt
  state { id name type } labels(first: 50) { nodes { name } }
  assignee { ${PERSON} } parent { ${REF} } cycle { id number name startsAt endsAt }
  project { id name } projectMilestone { id name }
  attachments(first: 25) { nodes { id url title sourceType metadata } }
  relations(first: 25) { nodes { id type relatedIssue { ${REF} } } }
  inverseRelations(first: 25) { nodes { id type issue { ${REF} } } }
  subscribers(first: 25) { nodes { email } }
  comments(first: 100) { nodes { id body createdAt parent { id } user { name email } reactions { emoji user { name email } }
    resolvedAt resolvingUser { name email } } }
  history(first: 50) { nodes { id createdAt actor { id name email } botActor { name } fromState { name }
    toState { name } fromAssignee { name }
    toAssignee { name } addedLabels { name } removedLabels { name } relationChanges { identifier type }
    attachment { title url } fromTitle toTitle fromPriority toPriority fromEstimate toEstimate fromDueDate toDueDate
    fromCycle { number } toCycle { number } fromProject { name } toProject { name } fromParent { identifier }
    toParent { identifier } } }`;

interface RawRef {
  id: string;
  identifier: string;
  title: string;
  url: string;
  state: { name: string; type: string } | null;
}
export interface RawPerson {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
}
interface Named {
  name: string;
}
interface RawHistory {
  id: string;
  createdAt: string;
  actor: { id: string; name: string; email: string } | null;
  botActor: Named | null; // an integration (GitHub, Slack) or automation acting, even when `actor` names a person
  fromState: Named | null;
  toState: Named | null;
  fromAssignee: Named | null;
  toAssignee: Named | null;
  addedLabels: Named[] | null;
  removedLabels: Named[] | null;
  relationChanges: { identifier: string; type: string }[] | null;
  attachment: { title: string; url: string } | null;
  fromTitle: string | null;
  toTitle: string | null;
  fromPriority: number | null;
  toPriority: number | null;
  fromEstimate: number | null;
  toEstimate: number | null;
  fromDueDate: string | null;
  toDueDate: string | null;
  fromCycle: { number: number } | null;
  toCycle: { number: number } | null;
  fromProject: Named | null;
  toProject: Named | null;
  fromParent: { identifier: string } | null;
  toParent: { identifier: string } | null;
}
export interface RawIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description: string | null;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  updatedAt: string;
  archivedAt: string | null;
  state: { id: string; name: string; type: string };
  labels: { nodes: Named[] };
  assignee: RawPerson | null;
  parent: RawRef | null;
  cycle: { id: string; number: number; name: string | null; startsAt: string; endsAt: string } | null;
  project: { id: string; name: string } | null;
  projectMilestone: { id: string; name: string } | null;
  attachments: { nodes: { id: string; url: string; title: string; sourceType: string | null; metadata: unknown }[] };
  relations: { nodes: { id: string; type: string; relatedIssue: RawRef }[] };
  inverseRelations: { nodes: { id: string; type: string; issue: RawRef }[] };
  subscribers: { nodes: { email: string }[] };
  comments: {
    nodes: {
      id: string;
      body: string;
      createdAt: string;
      parent: { id: string } | null;
      user: { name: string; email: string } | null;
      reactions: { emoji: string; user: { name: string; email: string } | null }[] | null;
      resolvedAt: string | null;
      resolvingUser: { name: string; email: string } | null;
    }[];
  };
  history: { nodes: RawHistory[] };
}

export function personOf(raw: RawPerson): LinearPerson {
  return { id: raw.id, name: raw.name, email: emailKey(raw.email), avatar: raw.avatarUrl ?? '' };
}

function refOf(raw: RawRef): LinearRef {
  return {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    url: raw.url,
    state: raw.state?.name ?? '',
    type: raw.state?.type ?? '',
  };
}

const RELATION_WORDS: Record<string, string> = { b: 'blocks', d: 'duplicate', r: 'related', s: 'related', x: 'blocks' };

function* historyOf(h: RawHistory): Generator<Omit<LinearHistoryRow, 'id' | 'at' | 'by'>> {
  const name = (n: Named | null) => n?.name ?? '';
  const text = (v: string | number | null) => (v === null ? '' : String(v));
  if (h.fromState || h.toState) yield { kind: 'moved', from: name(h.fromState), to: name(h.toState), detail: '' };
  if (h.fromAssignee || h.toAssignee) {
    yield { kind: 'edited', from: name(h.fromAssignee), to: name(h.toAssignee), detail: 'assignee' };
  }
  if (h.addedLabels?.length || h.removedLabels?.length) {
    const removed = (h.removedLabels ?? []).map((l) => l.name).join(', ');
    const added = (h.addedLabels ?? []).map((l) => l.name).join(', ');
    yield { kind: 'edited', from: removed, to: added, detail: 'labels' };
  }
  for (const r of h.relationChanges ?? []) {
    const kind = r.type.startsWith('r') ? 'unrelated' : 'related';
    yield { kind, from: RELATION_WORDS[r.type.slice(1, 2)] ?? 'related', to: r.identifier, detail: '' };
  }
  if (h.attachment) yield { kind: 'linked', from: '', to: h.attachment.title, detail: h.attachment.url };
  const pairs: [string, string | number | null, string | number | null][] = [
    ['title', h.fromTitle, h.toTitle],
    ['priority', h.fromPriority, h.toPriority],
    ['estimate', h.fromEstimate, h.toEstimate],
    ['due', h.fromDueDate, h.toDueDate],
    ['cycle', h.fromCycle?.number ?? null, h.toCycle?.number ?? null],
    ['project', name(h.fromProject) || null, name(h.toProject) || null],
    ['parent', h.fromParent?.identifier ?? null, h.toParent?.identifier ?? null],
  ];
  for (const [detail, from, to] of pairs) {
    if (from !== null || to !== null) yield { kind: 'edited', from: text(from), to: text(to), detail };
  }
}

export function issueOf(raw: RawIssue): LinearIssue {
  const self: LinearRef = {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    url: raw.url,
    state: raw.state.name,
    type: raw.state.type,
  };
  return {
    id: raw.id,
    identifier: raw.identifier,
    url: raw.url,
    title: raw.title,
    description: raw.description ?? '',
    priority: raw.priority,
    estimate: raw.estimate,
    dueDate: raw.dueDate,
    updatedAt: raw.updatedAt,
    archived: raw.archivedAt !== null,
    stateId: raw.state.id,
    stateType: raw.state.type,
    stateName: raw.state.name,
    labels: raw.labels.nodes.map((l) => l.name),
    comments: raw.comments.nodes.map((c) => ({
      id: c.id,
      body: c.body,
      createdAt: c.createdAt,
      parentId: c.parent?.id ?? '',
      userName: c.user?.name ?? 'Linear',
      userEmail: emailKey(c.user?.email ?? ''),
      reactions: (c.reactions ?? []).map((r) => ({
        emoji: r.emoji,
        name: r.user?.name ?? 'Linear',
        email: emailKey(r.user?.email ?? ''),
      })),
      resolvedAt: c.resolvedAt ?? '',
      resolvedByName: c.resolvingUser?.name ?? '',
      resolvedByEmail: emailKey(c.resolvingUser?.email ?? ''),
    })),
    assignee: raw.assignee ? personOf(raw.assignee) : null,
    parent: raw.parent ? refOf(raw.parent) : null,
    cycle: raw.cycle
      ? {
          id: raw.cycle.id,
          number: raw.cycle.number,
          name: raw.cycle.name ?? `Cycle ${raw.cycle.number}`,
          starts: raw.cycle.startsAt,
          ends: raw.cycle.endsAt,
        }
      : null,
    project: raw.project,
    milestone: raw.projectMilestone,
    attachments: raw.attachments.nodes.map((a) => ({
      id: a.id,
      url: a.url,
      title: a.title,
      pr: a.sourceType === 'github' || githubPr(a.url) ? prOf(a.url, a.metadata) : null,
    })),
    relations: [
      ...raw.relations.nodes.map((r) => ({ id: r.id, type: r.type, from: self, to: refOf(r.relatedIssue) })),
      ...raw.inverseRelations.nodes.map((r) => ({ id: r.id, type: r.type, from: refOf(r.issue), to: self })),
    ],
    subscribers: raw.subscribers.nodes.map((s) => emailKey(s.email)),
    history: raw.history.nodes.flatMap((h) =>
      [...historyOf(h)].map((row, n) => ({ ...row, id: `${h.id}#${n}`, at: h.createdAt, by: h.actor?.name ?? '' })),
    ),
    stateChange: stateChangeOf(raw.history.nodes, raw.state.name),
  };
}

// The latest entry that set the state it has now; none when the history Linear sent does not reach it.
function stateChangeOf(nodes: RawHistory[], state: string): LinearStateChange | null {
  const last = nodes
    .filter((h) => h.toState)
    .reduce<RawHistory | null>((a, h) => (!a || Date.parse(h.createdAt) > Date.parse(a.createdAt) ? h : a), null);
  if (last?.toState?.name !== state) return null;
  const person = last.actor && !last.botActor ? { id: last.actor.id, email: emailKey(last.actor.email) } : null;
  return { at: last.createdAt, person };
}

// What went wrong with Linear, in words a person can act on; never the request, so never the key.
export function linearTrouble(error: unknown): string {
  if (error instanceof AuthenticationLinearError || error instanceof ForbiddenLinearError)
    return 'Linear did not accept that key. Copy a personal API key from Linear’s settings again, all of it.';
  if (error instanceof RatelimitedLinearError) return 'Linear is limiting requests right now. Try again in a minute.';
  if (error instanceof NetworkLinearError || error instanceof InternalLinearError || !(error instanceof LinearError))
    return 'Linear is not answering right now. Try again in a few minutes.';
  return `Linear refused: ${error.message.slice(0, 200)}`;
}
