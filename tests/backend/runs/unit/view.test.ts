// A run as a card shows it: what its agent reported with what Docket asked of it since shown over it.
import { describe, expect, test } from 'bun:test';
import type { RequestRow } from '#backend/src/features/runs/view.repository.ts';
import type { RunRow } from '#backend/src/features/runs/utils/rows.ts';
import { shown } from '#backend/src/features/runs/utils/view.ts';

const run = (stage: RunRow['stage'], more: Partial<RunRow> = {}): RunRow => ({
  id: 'r1',
  issue: 'i1',
  agent: 'omar',
  companion: '',
  attempt: 1,
  stage,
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
  started: 1,
  updated: 10,
  ...more,
});

const request = (kind: RequestRow['kind'], state: RequestRow['state'], more: Partial<RequestRow> = {}): RequestRow => ({
  id: `${kind}-${state}`,
  runId: 'r1',
  kind,
  cause: 'person',
  by: 'person:omar@example.com',
  payload: {},
  state,
  why: '',
  createdMs: 20,
  sentMs: 0,
  ...more,
});

describe('a run with no request', () => {
  test('is shown as its agent reported it', () => {
    const r = run('working');
    expect(shown(r, [])).toBe(r);
  });

  test('ignores the requests of other runs', () => {
    const r = run('working');
    expect(shown(r, [request('stop', 'queued', { runId: 'other' })])).toBe(r);
  });
});

describe('a stop', () => {
  test('asked of a running run shows it stopping, the stop requested', () => {
    const out = shown(run('working', { mergeAt: 5 }), [request('stop', 'sent')]);
    expect(out).toMatchObject({ stage: 'stopping', mergeAt: 0, halt: { state: 'requesting', at: 20 } });
  });

  test('that never reached the agent shows stuck, the run still running', () => {
    const out = shown(run('working'), [request('stop', 'refused', { why: 'down' })]);
    expect(out).toMatchObject({ stage: 'stopping', halt: { state: 'stuck', why: 'down' } });
  });

  test('waiting for the agent’s owner only asks, and the run goes on', () => {
    const out = shown(run('working'), [request('stop', 'queued', { payload: { waitsOwner: true } })]);
    expect(out).toMatchObject({ stage: 'working', ask: { kind: 'stop' } });
  });

  test('changes nothing once the run is over', () => {
    const r = run('stopped');
    expect(shown(r, [request('stop', 'sent')])).toBe(r);
  });
});

describe('a resume or start', () => {
  test('a resume of an over run shows it queued again', () => {
    const out = shown(run('failed', { detail: 'x', resumeTo: 'work' }), [request('resume', 'queued')]);
    expect(out).toMatchObject({ stage: 'queued', detail: '', updated: 20 });
  });

  test('a start the agent did not get leaves a queued run waiting for the agent', () => {
    const out = shown(run('queued'), [request('start', 'refused', { why: 'down' })]);
    expect(out.wait).toEqual({ why: 'agent', until: 0, ahead: 0 });
  });

  test('a start the agent took (done) changes nothing', () => {
    const r = run('queued');
    expect(shown(r, [request('start', 'done')])).toBe(r);
  });
});

describe('an answer', () => {
  const asking = run('merge_ok', { ask: { kind: 'merge', text: 'Merge?', at: 5 } });
  const answer = (state: RequestRow['state']) =>
    request('decide', state, { payload: { ask: 'merge', askText: 'Merge?', yes: true } });

  test('sent is no longer asked', () => {
    expect(shown(asking, [answer('sent')]).ask).toBeNull();
  });

  test('refused asks again, saying why', () => {
    const out = shown(asking, [answer('refused')]);
    expect(out.ask?.text).toContain('answer again');
  });

  test('to an ask the run no longer has changes nothing', () => {
    const r = run('merge_ok', { ask: { kind: 'merge', text: 'Another?', at: 6 } });
    expect(shown(r, [answer('sent')])).toBe(r);
  });
});
