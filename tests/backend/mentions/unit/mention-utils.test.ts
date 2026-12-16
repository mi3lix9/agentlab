// The pure parts of the mentions: Docket's run rows and the agent's handoff and MCP messages.
import { describe, expect, test } from 'bun:test';
import {
  commentCall,
  handoff,
  initializeCall,
  issueKey,
  refusalOf,
  replyIn,
  rootOf,
} from '#backend/src/features/mentions/utils/run.ts';
import type { Mention } from '#backend/src/features/mentions/utils/types.ts';
import { actorOfRun, queuedRun, replyTo, summaryOf } from '#backend/src/features/mentions/utils/view.ts';

const run = { agent: 'sara', companion: 'maya', asked: 100, root: 'r1' };
const said = (id: string, over: Partial<Parameters<typeof replyTo>[1][number]> = {}) => ({
  id,
  parent: 'r1',
  created: 150,
  authorKind: 'agent',
  authorAgent: 'sara',
  authorCompanion: 'maya',
  ...over,
});

describe('a run as Docket keeps it', () => {
  test('a new run is queued, with nothing said or ended yet', () => {
    const row = queuedRun(
      { id: 'm1', issue: 'i1', comment: 'c1', root: 'r1', agent: 'sara', companion: '', by: 'omar@example.com' },
      42,
    );
    expect(row).toMatchObject({ id: 'm1', state: 'queued', thread: '', reason: '', reply: '', asked: 42, ended: 0 });
    expect(summaryOf(row)).toEqual({
      id: 'm1',
      agent: 'sara',
      companion: '',
      comment: 'c1',
      state: 'queued',
      thread: '',
      reason: '',
      asked: 42,
      ended: 0,
    });
  });

  test('it speaks as its agent, or as its companion', () => {
    expect(actorOfRun('sara', '')).toEqual({ kind: 'agent', agent: 'sara' });
    expect(actorOfRun('sara', 'maya')).toEqual({ kind: 'agent', agent: 'sara', companion: 'maya' });
  });

  test("its reply is the agent's newest comment in the thread since it was asked", () => {
    expect(replyTo(run, [said('a', { created: 120 }), said('b', { created: 180 }), said('c', { created: 160 })])).toBe(
      'b',
    );
    expect(replyTo(run, [said('r1', { parent: '', created: 130 })])).toBe('r1'); // the thread's first comment
  });

  test('a comment before the ask, in another thread or by another author is no reply', () => {
    expect(replyTo(run, [said('a', { created: 99 })])).toBeUndefined();
    expect(replyTo(run, [said('a', { parent: 'r2' })])).toBeUndefined();
    expect(replyTo(run, [said('a', { authorKind: 'person' })])).toBeUndefined();
    expect(replyTo(run, [said('a', { authorAgent: 'omar' })])).toBeUndefined();
    expect(replyTo(run, [said('a', { authorCompanion: '' })])).toBeUndefined();
    expect(replyTo(run, [])).toBeUndefined();
  });
});

const mention: Mention = {
  mentionId: 'm1',
  companion: 'maya',
  issue: {
    id: 'i1',
    identifier: 'AGE-3',
    title: 'Flaky login test',
    body: '',
    url: 'https://hub.example/docket/AGE-3',
    board: { id: 'b1', key: 'AGE', name: 'Agentlab' },
    labels: [],
    priority: 0,
  },
  comment: { id: 'c1', body: 'hi', by: { kind: 'person', email: 'sara@example.com' }, byName: 'Sara' },
  thread: '',
};

describe('a run as its agent works it', () => {
  test('its reply is handed over in a file named by its id, safe as a path', () => {
    expect(handoff('/state/handoff', 'm1')).toBe('/state/handoff/mentions/m1.json');
    expect(handoff('/state/handoff', '../x/y')).toBe('/state/handoff/mentions/.._x_y.json');
  });

  test('the issue is told by its id, else its identifier; the thread by its root, else its comment', () => {
    expect(issueKey(mention.issue)).toBe('i1');
    expect(issueKey({ identifier: 'AGE-3' })).toBe('AGE-3');
    expect(rootOf(mention)).toBe('c1');
    expect(rootOf({ ...mention, root: 'r1' })).toBe('r1');
  });

  test('the reply is what the chat wrote, trimmed; no file or no reply is none', () => {
    expect(replyIn({ reply: '  done  ' })).toBe('done');
    expect(replyIn({ reply: 3 })).toBe('3');
    expect(replyIn({})).toBe('');
    expect(replyIn(undefined)).toBe('');
    expect(replyIn('text')).toBe('');
  });

  test('it posts its reply with the comment tool, in its thread', () => {
    expect(initializeCall('m1')).toMatchObject({ id: 'init-m1', method: 'initialize' });
    expect(commentCall(mention, 'done')).toEqual({
      jsonrpc: '2.0',
      id: 'reply-m1',
      method: 'tools/call',
      params: { name: 'comment', arguments: { issue: 'i1', body: 'done', parent: 'c1' } },
    });
  });

  test('Docket refuses a reply with an error or a tool error, in words; otherwise it took it', () => {
    expect(refusalOf(null)).toBeUndefined();
    expect(refusalOf({ result: {} })).toBeUndefined();
    expect(refusalOf({ error: { code: -1, message: 'the issue is archived' } })).toBe('the issue is archived');
    expect(refusalOf({ result: { isError: true, content: [{ text: 'no' }, { text: 'such issue' }] } })).toBe(
      'no such issue',
    );
  });
});
