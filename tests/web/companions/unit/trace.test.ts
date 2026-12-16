import type { TraceLine } from '@agentlab/core/hub-companions';
import { actorLabel, askerOf, reviewStanding, traceGlyph, traceRows } from '@/features/cases/utils/trace';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 15, 10, 0);

const line = (step: string, title: string, over: Partial<TraceLine> = {}): TraceLine => ({
  at: T0,
  actor: 'system',
  step,
  title,
  outcome: '',
  link: '',
  ok: true,
  recorded: true,
  ...over,
});

const asked = line('requested', 'Sara asked for a review', { actor: 'Sara', outcome: 'in #reviews' });
const queued = line('gated', 'Queued', { outcome: 'taken in turn' });
const started = line('started', 'Review started', { outcome: 'at abc1234' });

describe('who a step names', () => {
  it('names a person, the agent and GitHub, and says nothing of the machinery', () => {
    expect(actorLabel({ actor: 'system', step: 'started' })).toBe('');
    expect(actorLabel({ actor: 'job', step: 'started' })).toBe('');
    expect(actorLabel({ actor: 'docket', step: 'handed_back' })).toBe('');
    expect(actorLabel({ actor: 'review guard', step: 'guard_refused' })).toBe('');
    expect(actorLabel({ actor: 'agent', step: 'handed' })).toBe('Agent');
    expect(actorLabel({ actor: 'github', step: 'posted' })).toBe('GitHub');
    expect(actorLabel({ actor: 'owner', step: 'stopped' })).toBe('You');
    expect(actorLabel({ actor: 'Omar', step: 'stopped' })).toBe('Omar');
  });

  it('leaves the asker to the title that already names them, and a climb is the agent whatever it signed', () => {
    expect(actorLabel({ actor: 'Sara', step: 'requested' })).toBe('');
    expect(actorLabel({ actor: 'standard', step: 'climbed' })).toBe('Agent');
  });

  it('reads the asker from the ask, and says nothing when it was you', () => {
    expect(askerOf([asked, queued])).toBe('Sara');
    expect(askerOf([line('requested', 'You asked for a review', { actor: 'owner' })])).toBe('');
    expect(askerOf([queued])).toBe('');
  });
});

describe('a step is marked by what it was', () => {
  it('a done step is a check, a wait a clock, a climb an arrow, a failure an alert, a note an info glyph', () => {
    expect(traceGlyph(started)).toEqual(['check', undefined]);
    expect(traceGlyph(line('waiting', 'Waiting: usage limit'))[0]).toBe('clock');
    expect(traceGlyph(line('climbed', 'Climbed to the deep tier'))[0]).toBe('up');
    expect(traceGlyph(line('failed', 'Failed', { ok: false }))).toEqual(['alert', 'bad']);
    expect(traceGlyph(line('gated', 'Refused: the PR is closed', { ok: false }))).toEqual(['alert', 'bad']);
    expect(traceGlyph(line('sized', 'Sized'))[0]).toBe('info');
    expect(traceGlyph(line('told', 'Told Sara how it ended'))[0]).toBe('info');
    expect(traceGlyph(line('stopped', 'Stopped'))[0]).toBe('close');
  });

  it('an approved review is green and one with changes asked for is not', () => {
    expect(traceGlyph(line('done', 'Approved'))).toEqual(['check', 'ok']);
    expect(traceGlyph(line('done', 'Changes requested'))).toEqual(['check', 'warn']);
  });

  it('a step that is not recorded is an info glyph that says so', () => {
    const gap = line('posted', 'Posted on GitHub', { at: null, recorded: false });
    expect(traceGlyph(gap)[0]).toBe('info');
    expect(traceRows([gap], '/c')[0]?.detail).toBe('Not recorded');
  });
});

describe('the rows', () => {
  it('a wait has a title only, and its subtitle says how long it held', () => {
    const rows = traceRows(
      [
        started,
        line('waiting', 'Waiting: usage limit until 2:30 PM', { at: T0 + MIN }),
        line('waited', 'Limit reset, starting', { at: T0 + 4 * MIN }),
      ],
      '/c',
    );
    expect(rows[1]).toMatchObject({ title: 'Waiting: usage limit until 2:30 PM', detail: 'held 3 min' });
    expect(rows[2]).toMatchObject({ title: 'Limit reset, starting', detail: '' });
  });

  it('a wait that is still going says so', () => {
    const rows = traceRows([started, line('waiting', 'Waiting: usage limit', { at: T0 + MIN })], '/c');
    expect(rows[1]?.detail).toBe('still waiting');
  });

  it('puts the actor before what came of the step, only when there is one worth naming', () => {
    const rows = traceRows(
      [
        asked,
        queued,
        line('handed', 'Handed over its review', { actor: 'agent', outcome: 'its review.json was taken' }),
        line('posted', 'Review posted on GitHub', { actor: 'github', outcome: '2 findings', link: 'https://x.test' }),
      ],
      '/c',
    );
    expect(rows.map((r) => r.detail)).toEqual([
      'in #reviews',
      'taken in turn',
      'Agent · its review.json was taken',
      'GitHub · 2 findings',
    ]);
    expect(rows[3]?.link).toBe('https://x.test');
  });

  it('a re-review leads to the case of the other review', () => {
    const rows = traceRows([line('earlier', 'Earlier review of this pull request', { to: 'T:1 x' })], '/cases');
    expect(rows[0]?.to).toBe('/cases/T%3A1%20x');
  });
});

describe('where the review stands, in its own words', () => {
  it('is approved once it is done and approved', () => {
    const lines = [asked, queued, started, line('posted', 'Review posted on GitHub'), line('done', 'Approved')];
    expect(reviewStanding(lines)).toEqual(['Approved', 'ok']);
  });

  it('is changes requested when the review asked for them', () => {
    expect(reviewStanding([asked, queued, started, line('done', 'Changes requested')])).toEqual([
      'Changes requested',
      'warn',
    ]);
  });

  it('is the wait it is in, with what it waits for', () => {
    expect(reviewStanding([asked, queued, started, line('waiting', 'Waiting: usage limit until 2:30 PM')])).toEqual([
      'Waiting: usage limit until 2:30 PM',
      'warn',
    ]);
  });

  it('is reviewing again when the wait ended after the start, and queued when it ended before it', () => {
    const waiting = line('waiting', 'Waiting: usage limit');
    const waited = line('waited', 'Limit reset, starting');
    expect(reviewStanding([asked, started, waiting, waited])?.[0]).toBe('Reviewing');
    expect(reviewStanding([asked, queued, waiting, waited])?.[0]).toBe('Queued');
  });

  it('is failed, stopped, refused or waiting for you by the step that says so', () => {
    expect(reviewStanding([asked, started, line('failed', 'Failed', { ok: false })])).toEqual(['Failed', 'bad']);
    expect(reviewStanding([asked, started, line('stopped', 'Stopped')])).toEqual(['Stopped', 'idle']);
    expect(reviewStanding([asked, line('gated', 'Refused: the PR is closed', { ok: false })])).toEqual([
      'Refused',
      'bad',
    ]);
    expect(reviewStanding([asked, started, line('asked_owner', 'Asked the owner a question')])).toEqual([
      'Waiting for you',
      'warn',
    ]);
  });

  it('a posted review that had trouble and then ended is read by its end, not the trouble', () => {
    const lines = [
      started,
      line('publish_failed', 'Review posted with trouble', { ok: false }),
      line('done', 'Approved'),
    ];
    expect(reviewStanding(lines)).toEqual(['Approved', 'ok']);
  });

  it('says nothing when no step moved it', () => {
    expect(reviewStanding([line('status', 'Status told')])).toBeUndefined();
    expect(reviewStanding([])).toBeUndefined();
  });
});
