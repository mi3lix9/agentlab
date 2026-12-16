// A companion at work on Docket: @mentioning one of the owner's companions on an issue asks it to act on it. The
// Docket service resolves the mention among the writer's own companions and sends `runMention` here; the
// `mention-run` job (service.ts) starts a T3 chat in this agent, in the companion's role, with the issue and the asking
// comment. The chat is granted to the companion as it starts, so the Docket MCP server offers it only the companion's
// tools, with which it changes the board live. Its answer is handed over as a file, which becomes the companion's reply
// in the thread (a file rather than the comment tool: the run then knows its reply, a silent chat is reminded once, and
// the reply always lands in the asking thread). No companion named: the agent itself answers, with its own chats'
// tools. A later mention of the same companion in the same thread goes on in the same chat. The run's states are its
// machine's (machine.ts), kept on its row; this file holds what the job reads and writes, as plain values.
import { join } from 'node:path';
import { emailKey } from '@agentlab/core/person-rules';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { freshMention, mentionState, restoreMention, type MentionSnapshot } from '@/features/mentions/machine.ts';
import type { MentionRow } from '@/features/mentions/schema.ts';
import type { Mention } from './types.ts';

export const GIVE_UP_MS = HOUR_MS; // a chat that has not answered by then has failed
export const MAX_CHATS = 2; // companions' chats at work at once; another mention waits for a slot

// The file a run's chat hands its reply over in.
export function handoff(dir: string, mentionId: string): string {
  return join(dir, 'mentions', `${mentionId.replace(/[^\w.-]/g, '_')}.json`);
}

// Only the owner's words start this agent's companions: a mention someone else wrote never runs here.
export function fromOwner(owner: string, by: Mention['comment']['by']): boolean {
  const own = emailKey(owner);
  return by.kind === 'person' && own !== '' && emailKey(by.email) === own;
}

// Docket's id of the issue, which never changes (its identifier changes when Linear renames it or it moves board); an
// identifier only from a Docket before ids.
export function issueKey(issue: Pick<Mention['issue'], 'id' | 'identifier'>): string {
  return issue.id ?? issue.identifier;
}

export function rootOf(m: Pick<Mention, 'root' | 'comment'>): string {
  return m.root ?? m.comment.id;
}

// The row of a run noted as soon as the service's dispatch arrives.
export function dispatchedRow(
  m: Pick<Mention, 'mentionId' | 'issue' | 'root' | 'comment' | 'companion'>,
  nowMs: number,
): MentionRow {
  const first = freshMention();
  return {
    mentionId: m.mentionId,
    issue: issueKey(m.issue),
    root: rootOf(m),
    companion: m.companion ?? '',
    thread: '',
    state: mentionState(first),
    context: first.context,
    atMs: nowMs,
  };
}

// The run's machine as its row keeps it; a row from before machines comes back in its state, its chat from the row.
export function snapshotOf(row: MentionRow): MentionSnapshot {
  return restoreMention(row.state, row.context ?? { thread: row.thread, startedMs: row.atMs, reply: '', why: '' });
}

// The reply a chat handed over in its file ('' : none).
export function replyIn(got: unknown): string {
  return isRecord(got) ? str(got['reply']).trim() : '';
}

// The MCP messages that post a reply as the companion's comment in the asking thread.
export function initializeCall(mentionId: string): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: `init-${mentionId}`,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agentlab-mention', version: '1' } },
  };
}

export const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };

export function commentCall(m: Mention, reply: string): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: `reply-${m.mentionId}`,
    method: 'tools/call',
    params: { name: 'comment', arguments: { issue: issueKey(m.issue), body: reply, parent: rootOf(m) } },
  };
}

// Why Docket did not take the reply (undefined: it did).
export function refusalOf(out: Record<string, unknown> | null): string | undefined {
  const error = out?.['error'];
  const result = out?.['result'];
  if (!(isRecord(error) || (isRecord(result) && result['isError'] === true))) return undefined;
  const content = isRecord(result) && Array.isArray(result['content']) ? result['content'] : [];
  return isRecord(error) ? str(error['message']) : content.map((c) => (isRecord(c) ? str(c['text']) : '')).join(' ');
}
