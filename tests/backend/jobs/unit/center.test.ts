// The Jobs page's scope: people see and control their own jobs; an admin sees everyone else's status (kind, state,
// times: never a title, reason or log) and controls only the host's and their own; every control names who asked.
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobView } from '@agentlab/core/jobs';
import { get, post, proved, testHub, type Answer, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

function job(queue: string, id: string, state: JobView['state'], title: string, extra: Partial<JobView> = {}): JobView {
  return {
    queue,
    id,
    name: 'review',
    title,
    state,
    attempt: state === 'failed' ? 8 : 0,
    attempts: 8,
    nextTryAt: null,
    failedReason: state === 'failed' ? 'T3 said: the chat about the merger is gone' : null,
    progress: null,
    createdAt: 1000,
    finishedAt: null,
    ...extra,
  };
}

interface Page {
  sources: { key: string; owned: boolean; reachable: boolean }[];
  jobs: (JobView & { source: string; owned: boolean })[];
  schedules: { source: string; name: string }[];
}

let t: TestHub;
beforeEach(() => {
  t = testHub();
  t.up.agentJobs['admin'] = [job('agent', 'a1', 'active', 'Review acme/app#7')];
  t.up.agentJobs['sara'] = [
    job('docket', 's1', 'failed', 'Plan for the merger memo'),
    job('agent', 's2', 'delayed', 'Continue "salary talk"', { why: 'the usage limit', nextTryAt: 5000 }),
  ];
  t.up.hostJobs = [job('host', 'h1', 'waiting', 'Update agentlab', { name: 'update' })];
  t.up.hostSchedules = [
    {
      queue: 'host',
      name: 'update',
      job: 'update',
      pattern: '0 3 * * *',
      every: null,
      tz: 'UTC',
      next: 9000,
      paused: false,
    },
  ];
});

function said(a: Answer): unknown {
  const body = a.json as { message?: unknown; error?: unknown };
  return a.status === 200 ? body.message : body.error;
}

describe('the Jobs page', () => {
  test('a person sees only their own jobs, whole, and no host', async () => {
    const page = (await get(t, '/api/jobs', SARA)).json as Page;
    const rows = page.jobs.map((j) => [j.source, j.id, j.title, j.owned]);
    expect(rows).toContainEqual(['agent:sara', 's1', 'Plan for the merger memo', true]);
    expect(rows).toContainEqual(['agent:sara', 's2', 'Continue "salary talk"', true]);
    expect(page.jobs.some((j) => j.source === 'agent:admin' || j.source === 'host')).toBe(false);
    expect(page.sources.some((s) => s.key === 'host')).toBe(false);
    expect(page.jobs.find((j) => j.id === 's2')?.why).toBe('the usage limit');
  });

  test("an admin sees others' jobs as status only: no title, reason or log, and no controls", async () => {
    const page = (await get(t, '/api/jobs', ADMIN)).json as Page;
    const theirs = page.jobs.find((j) => j.id === 's1');
    expect(theirs).toMatchObject({ source: 'agent:sara', owned: false, state: 'failed', title: 'Review' });
    expect(theirs?.failedReason).toBe('Failed');
    expect(JSON.stringify(page.jobs)).not.toContain('merger');
    expect(JSON.stringify(page.jobs)).not.toContain('salary');
    expect(page.jobs.find((j) => j.id === 'a1')).toMatchObject({ owned: true, title: 'Review acme/app#7' });
    expect(page.jobs.find((j) => j.id === 'h1')).toMatchObject({ source: 'host', owned: true });
    expect(page.schedules.map((s) => [s.source, s.name])).toEqual([['host', 'update']]); // the host's, not sara's
    const detail = await get(t, '/api/jobs/one?source=agent:sara&queue=docket&id=s1', ADMIN);
    expect((detail.json as { log: string[]; job: JobView }).log).toEqual([]);
    expect(JSON.stringify(detail.json)).not.toContain('merger');
    const tried = await post(
      t,
      '/api/jobs/act',
      { source: 'agent:sara', queue: 'docket', id: 's1', action: 'retry' },
      ADMIN,
    );
    expect([tried.status, said(tried)]).toEqual([400, 'Only its owner can do that.']);
    expect(t.up.jobActs).toEqual([]);
  });

  test("a job's T3 chat opens in its agent's T3 app for its owner; an admin gets no link into it", async () => {
    const userdata = join(t.root, 'agents', 'sara', 'home', '.t3', 'userdata');
    mkdirSync(userdata, { recursive: true });
    writeFileSync(join(userdata, 'environment-id'), 'env-s\n');
    t.up.agentJobs['sara'] = [
      job('agent', 's3', 'delayed', 'Continue “salary talk”', { link: { label: 'T3 chat', thread: 'chat-9' } }),
      job('docket', 's4', 'waiting', 'Plan the work for ENG-1', {
        link: { label: 'ENG-1', href: 'https://hub.example.com/docket/ENG-1' },
      }),
    ];
    const mine = (await get(t, '/api/jobs', SARA)).json as Page;
    expect(mine.jobs.find((j) => j.id === 's3')?.link).toEqual({
      label: 'T3 chat',
      href: 't3code://threads/env-s/chat-9',
    });
    expect(mine.jobs.find((j) => j.id === 's4')?.link).toEqual({
      label: 'ENG-1',
      href: 'https://hub.example.com/docket/ENG-1',
    });
    const admin = (await get(t, '/api/jobs', ADMIN)).json as Page;
    expect(admin.jobs.filter((j) => j.source === 'agent:sara').map((j) => j.link)).toEqual([undefined, undefined]);
    expect(JSON.stringify(admin.jobs)).not.toContain('chat-9');
  });

  test('a control goes to the stack that owns the job, in the name of who asked', async () => {
    const cancel = await post(
      t,
      '/api/jobs/act',
      { source: 'agent:sara', queue: 'agent', id: 's2', action: 'cancel' },
      SARA,
    );
    expect(said(cancel)).toBe('Cancelled.');
    // a running one is not said cancelled before its worker stopped it
    const running = await post(
      t,
      '/api/jobs/act',
      { source: 'agent:admin', queue: 'agent', id: 'a1', action: 'cancel' },
      ADMIN,
    );
    expect(said(running)).toBe('Cancel sent: it shows Cancelling until its worker stops it.');
    t.up.jobActs.pop();
    expect(t.up.jobActs).toEqual([
      { stack: 'sara', call: 'act', input: { queue: 'agent', id: 's2', action: 'cancel', by: 'sara@example.com' } },
    ]);
    const refused = await post(
      t,
      '/api/jobs/act',
      { source: 'agent:sara', queue: 'agent', id: 's2', action: 'retry' },
      SARA,
    );
    expect([refused.status, said(refused)]).toEqual([400, 'Only a failed job can be retried.']);
    const unknown = await post(t, '/api/jobs/act', { source: 'host', queue: 'host', id: 'h1', action: 'cancel' }, SARA);
    expect(unknown.status).toBe(400); // the host's jobs are not theirs to see
  });

  test('bulk: grouped by stack, each counted; others’ jobs left alone and said', async () => {
    const bulk = await post(
      t,
      '/api/jobs/bulk',
      {
        action: 'cancel',
        jobs: [
          { source: 'agent:admin', queue: 'agent', id: 'a1' },
          { source: 'host', queue: 'host', id: 'h1' },
          { source: 'agent:sara', queue: 'agent', id: 's2' },
        ],
      },
      ADMIN,
    );
    expect(said(bulk)).toBe('2 jobs cancelled or stopping; 1 job not: only its owner can do that.');
    expect(t.up.jobActs.map((a) => a.stack).toSorted()).toEqual(['admin', 'host']);
  });

  test('queues and schedules are their owner’s to pause, and an admin’s for the host', async () => {
    expect(
      said(
        await post(t, '/api/jobs/schedule', { source: 'host', queue: 'host', name: 'update', action: 'pause' }, ADMIN),
      ),
    ).toBe('Paused until you resume it.');
    expect(
      said(await post(t, '/api/jobs/queue', { source: 'agent:sara', queue: 'agent', action: 'pause' }, ADMIN)),
    ).toBe('Only its owner can do that.');
    expect(
      said(await post(t, '/api/jobs/queue', { source: 'agent:sara', queue: 'agent', action: 'pause' }, SARA)),
    ).toStartWith('Paused');
    expect(t.up.jobActs.map((a) => [a.stack, a.call])).toEqual([
      ['host', '/api/jobs/schedule'],
      ['sara', '/api/jobs/queue'],
    ]);
  });

  test('a stack that does not answer is said, not an error', async () => {
    t.up.down.add('sara');
    const page = (await get(t, '/api/jobs', SARA)).json as Page;
    expect(page.sources.find((s) => s.key === 'agent:sara')?.reachable).toBe(false);
  });
});
