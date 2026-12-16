// An issue's card on a board, assembled from the issue and what was read about it: its run, its sub-issues and
// blockers, its links, comments and who it is for.
import type { IssueCard } from '@agentlab/core/docket';
import { RUNNING, actorKey } from '@agentlab/core/docket-model';
import type { BoardRow, StatusOf } from '@/features/boards/index.ts';
import type { RunRow } from '@/core/utils/docket-runs.ts';
import { identifier } from './identifier.ts';
import type { IssueRow, LinkRow } from './types.ts';

// What cards read besides their issue rows, read once for all of them.
export interface Lookups {
  kids: Map<string, string[]>; // by parent: its children's statuses (not archived)
  blockers: Map<string, string[]>;
  runs: Map<string, RunRow>;
  links: Map<string, LinkRow[]>;
  comments: Map<string, number>;
  duplicates: Map<string, string>;
  names: Map<string, string>; // by assignee's actor key
  statusOf: StatusOf;
}

// What a card needs worked out of the parts above issues, for this issue alone.
export interface CardParts {
  done: (status: string) => boolean; // whether a status of its board is a closed one
  ownerEmail: string; // whom the agent it is for belongs to ('' : none)
  startText: string; // what an ask to start it says
  slotsAhead: number; // the issues ahead of it for a pipeline slot
  resume: IssueCard['resume'];
  waitsOn: IssueCard['waitsOn'];
}

export function cardOf(issue: IssueRow, board: BoardRow, viewer: string, got: Lookups, parts: CardParts): IssueCard {
  const kids = got.kids.get(issue.id) ?? [];
  const blockers = got.blockers.get(issue.id) ?? [];
  const run = got.runs.get(issue.id);
  const links = got.links.get(issue.id) ?? [];
  const prLink = links.find((l) => l.pr);
  const ask =
    issue.start?.state === 'ask'
      ? { kind: 'start' as const, text: parts.startText, at: issue.start.at, to: parts.ownerEmail, mergeAt: 0 }
      : run?.ask && RUNNING.includes(run.stage)
        ? { kind: run.ask.kind, text: run.ask.text, at: run.ask.at, to: parts.ownerEmail, mergeAt: run.mergeAt }
        : null;
  const note =
    issue.start?.state === 'wip' || issue.start?.state === 'blocked'
      ? issue.start.why
      : run?.stage === 'merge_ok' && board.pipeline.merge === 'never'
        ? `Ready to merge: merge it on GitHub (${run.pr?.url ?? ''}).`
        : (run?.detail ?? '');
  const wait =
    issue.start?.state === 'wip'
      ? { why: 'slot' as const, until: 0, ahead: parts.slotsAhead }
      : run && RUNNING.includes(run.stage)
        ? run.wait // a queued run's wait, or the usage limit holding a running run's chat
        : null;
  return {
    id: issue.id,
    board: board.id,
    identifier: identifier(board, issue),
    number: issue.number,
    title: issue.title,
    status: issue.status,
    position: issue.position,
    priority: issue.priority,
    labels: issue.labels,
    project: issue.project,
    assignee: issue.assignee,
    assigneeName: issue.assignee ? (got.names.get(actorKey(issue.assignee)) ?? '') : (issue.linearAssignee?.name ?? ''),
    linearAssignee: issue.assignee ? null : issue.linearAssignee,
    mine:
      issue.assignee?.kind === 'person'
        ? issue.assignee.email === viewer
        : issue.assignee?.kind === 'agent' && parts.ownerEmail === viewer,
    estimate: issue.estimate,
    due: issue.due,
    parent: issue.parent,
    children: [kids.filter(parts.done).length, kids.length],
    comments: got.comments.get(issue.id) ?? 0,
    blocked: blockers.length > 0,
    waitingOn: blockers,
    closed: parts.done(issue.status),
    duplicateOf: got.duplicates.get(issue.id) ?? '',
    cycle: issue.cycle,
    milestone: issue.milestone,
    links: links.length,
    creator: issue.creator,
    stage: run?.stage ?? null,
    halt: run?.halt ? { state: run.halt.state, why: run.halt.why } : null,
    resume: parts.resume,
    ask,
    pr: run?.pr ?? (prLink?.pr ? { repo: prLink.pr.repo, number: prLink.pr.number, url: prLink.url } : null),
    note,
    wait,
    picked: run?.picked ?? '',
    ran: run?.updated ?? null,
    waitsOn: parts.waitsOn,
    linear: { key: issue.linearKey, url: issue.linearUrl, synced: issue.linearSync.state },
    archived: issue.archived,
    created: issue.created,
    updated: issue.updated,
    entered: issue.entered,
  };
}
