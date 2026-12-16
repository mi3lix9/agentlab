import type { HubJob } from '@agentlab/core/hub-system';
import {
  actionsFor,
  clockAt,
  filtered,
  grouped,
  jobKey,
  lastRun,
  parseJobKey,
  repeats,
  stateLabel,
  stateWords,
  timeline,
} from '@/shared/utils/jobs';

const NOW = 1_800_000_000_000;

function job(id: string, state: HubJob['state'], extra: Partial<HubJob> = {}): HubJob {
  return {
    queue: 'agent',
    id,
    name: 'review',
    title: `Job ${id}`,
    state,
    attempt: 1,
    attempts: 8,
    nextTryAt: null,
    failedReason: null,
    progress: null,
    createdAt: NOW - 60_000,
    finishedAt: null,
    source: 'agent:sara',
    sourceLabel: 'sara',
    kind: 'agent',
    agent: 'sara',
    owned: true,
    ...extra,
  };
}

describe('jobs', () => {
  it('offers the controls its queue sends, and none on another person’s job', () => {
    expect(actionsFor(job('a', 'delayed', { actions: ['run-now', 'pause', 'cancel'] }))).toEqual([
      'run-now',
      'pause',
      'cancel',
    ]);
    expect(actionsFor(job('a', 'completed'))).toEqual([]);
    expect(actionsFor(job('a', 'failed', { actions: ['retry', 'dismiss'], owned: false }))).toEqual([]);
  });

  it('groups in the page’s order, paused with waiting, cancelled with done', () => {
    const list = [
      job('d', 'completed', { finishedAt: NOW }),
      job('c', 'cancelled', { finishedAt: NOW - 1 }),
      job('p', 'paused'),
      job('w', 'waiting'),
      job('r', 'active'),
      job('f', 'failed'),
    ];
    expect(grouped(list).map(([g, js]) => [g, js.map((j) => j.id)])).toEqual([
      ['running', ['r']],
      ['waiting', ['p', 'w']],
      ['failed', ['f']],
      ['done', ['d', 'c']],
    ]);
  });

  it('filters by where, kind and state', () => {
    const list = [job('a', 'failed'), job('b', 'failed', { source: 'host', name: 'update' }), job('c', 'active')];
    expect(filtered(list, { where: 'host', kind: '', group: '' }).map((j) => j.id)).toEqual(['b']);
    expect(filtered(list, { where: '', kind: 'review', group: 'failed' }).map((j) => j.id)).toEqual(['a']);
  });

  it('says why a job waits, and a failure’s first line', () => {
    const limit = job('a', 'delayed', { why: 'the usage limit', nextTryAt: NOW + 3_600_000 });
    expect(stateWords(limit, NOW)).toMatch(/^Waiting for the usage limit · until /);
    expect(stateWords(job('b', 'failed', { failedReason: 'T3 said no\nstack' }), NOW)).toBe('T3 said no');
    expect(stateWords(job('c', 'paused', { why: 'paused by sara@example.com' }), NOW)).toBe(
      'Paused by sara@example.com',
    );
    expect(stateWords(job('d', 'retrying', { attempt: 2, nextTryAt: null }), NOW)).toBe('Try 3 of 8');
    // cancelled while it ran: never said cancelled before its worker stopped it
    const stopping = job('e', 'cancelling', { why: 'cancelled by sara@example.com' });
    expect(stateWords(stopping, NOW)).toBe('Cancelling: cancelled by sara@example.com · its worker is stopping it');
    // the sheet's State value: a word or two that fits a phone, whatever the job says besides
    expect([limit, job('b', 'failed'), stopping, job('d', 'retrying')].map(stateLabel)).toEqual([
      'Waiting',
      'Failed',
      'Cancelling',
      'Retrying',
    ]);
    expect(actionsFor(stopping)).toEqual([]);
  });

  it('says when a job was queued apart from when it starts, started or ended, as clock times', () => {
    const t = (ms: number) => clockAt(ms, NOW);
    const queued = NOW - 22 * 60_000;
    expect(timeline(job('a', 'delayed', { createdAt: queued, nextTryAt: NOW + 3_600_000 }), NOW)).toBe(
      `queued ${t(queued)} · starts ${t(NOW + 3_600_000)}`,
    );
    // a wait's end is said by its state words already
    const limit = job('b', 'delayed', { createdAt: queued, why: 'the usage limit', nextTryAt: NOW + 60_000 });
    expect(timeline(limit, NOW)).toBe(`queued ${t(queued)}`);
    expect(timeline(job('c', 'active', { createdAt: queued, startedAt: NOW - 60_000 }), NOW)).toBe(
      `queued ${t(queued)} · started ${t(NOW - 60_000)}`,
    );
    expect(timeline(job('d', 'completed', { createdAt: queued, finishedAt: NOW }), NOW)).toBe(
      `queued ${t(queued)} · ended ${t(NOW)}`,
    );
    expect(stateWords(job('e', 'delayed', { nextTryAt: NOW + 60_000 }), NOW)).toBe('Set to start later');
    // another day says its weekday
    expect(clockAt(NOW - 3 * 86_400_000, NOW)).toMatch(/^[A-Z][a-z]{2}/);
  });

  it('says how a schedule’s last run went', () => {
    expect(lastRun(null, NOW)).toBe('not run yet');
    expect(lastRun({ at: NOW - 10_000, ok: true, reason: null }, NOW)).toBe('last ran just now');
    expect(lastRun({ at: NOW - 7_200_000, ok: false, reason: 'GitHub said no\nstack' }, NOW)).toBe(
      'last run failed 2 h ago: GitHub said no',
    );
    expect(lastRun({ at: NOW - 7_200_000, ok: false, reason: 'could not back up:\n  a\n  b' }, NOW)).toBe(
      'last run failed 2 h ago: could not back up: a',
    );
  });

  it('keeps a job’s address whole, its id with bars too', () => {
    const ref = { source: 'agent:sara', queue: 'docket', id: 'step|7' };
    expect(parseJobKey(jobKey(ref))).toEqual(ref);
    expect(parseJobKey('nonsense')).toBeNull();
  });

  it('says a schedule plainly', () => {
    expect(repeats({ pattern: null, every: 6 * 3_600_000 })).toBe('Every 6 hours');
    expect(repeats({ pattern: null, every: 15 * 60_000 })).toBe('Every 15 minutes');
    expect(repeats({ pattern: '0 * * * *', every: null })).toBe('Hourly at :00');
    expect(repeats({ pattern: '0 3 * * 1', every: null })).toBe('0 3 * * 1');
    expect(repeats({ pattern: '0 3,15 * * *', every: null })).toMatch(/^Daily at 3:00\s?AM and 3:00\s?PM$/);
  });
});
