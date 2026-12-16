// The small rules of the card pipeline: where a run works, whom a pending start was readied by, a new run, and the order
// issues wait in.
import { priorityRank } from '@agentlab/core/docket-rules';
import type { BoardRow, ProjectRow, Who } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import type { RunRow } from './rows.ts';

// The repository of the issue's project, else the board's ('' : none, and the agent picks one of its workspace's).
export function repoOf(projects: ProjectRow[], issue: IssueRow, board: BoardRow): string {
  return projects.find((p) => p.id === issue.project)?.repo || board.pipeline.repo;
}

// The agent a pending start's key names ('' : it is no agent's).
export function keyAgent(key: string): string {
  return key.startsWith('agent:') ? (key.slice('agent:'.length).split('/')[0] ?? '') : '';
}

// Who readied an issue, from the key its pending start keeps; `owner`: the owner of the key's agent.
export function whoOf(key: string, owner: string): Who {
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    return companion ? { kind: 'agent', agent, owner, companion } : { kind: 'agent', agent, owner };
  }
  return { kind: 'person', email: key.replace(/^person:/, ''), admin: false };
}

// Most urgent first, then in the status's order.
export function byUrgency(a: IssueRow, b: IssueRow): number {
  return priorityRank(a.priority) - priorityRank(b.priority) || a.position - b.position;
}

// A run just made for the issue's agent, queued.
export function queuedRun(id: string, issue: IssueRow, agent: string, attempt: number, now: number): RunRow {
  return {
    id,
    issue: issue.id,
    agent,
    companion: issue.assignee?.kind === 'agent' ? (issue.assignee.companion ?? '') : '',
    attempt,
    stage: 'queued',
    detail: '',
    picked: '',
    pr: null,
    ask: null,
    halt: null,
    wait: null,
    resumeTo: '',
    stopCause: '',
    stopBy: '',
    seq: 0,
    mergeAt: 0,
    dismissed: false,
    started: now,
    updated: now,
  };
}
