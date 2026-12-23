// The QA kits service over a real runs.db and temporary folders, with a fake T3: one chat at a time, what a restart
// finds, how a chat that is over is judged and Stop.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { Database, MIGRATIONS, openDatabase, type Opened } from '#backend/src/core/database.ts';
import {
  QaKitsFoldersService,
  QaKitsRepository,
  QaKitsService,
  type Outcome,
  type QaKitHost,
} from '#backend/src/features/qa-kits/index.ts';

const NOW = 1_800_000_000_000;
const REPO = 'acme/web';

const root = mkdtempSync(join(tmpdir(), 'qa-kits-'));
let n = 0;

interface World {
  home: string;
  workspace: string;
  now: number;
  outcome: Outcome;
  unready: string;
  started: { project: string; title: string; prompt: string }[];
  stopped: string[];
  nudged: string[];
  fails: boolean;
  opened: Opened;
}

let w: World;

beforeEach(() => {
  n += 1;
  w = {
    home: join(root, `${n}`, 'home'),
    workspace: join(root, `${n}`, 'workspace'),
    now: NOW,
    outcome: 'going',
    unready: '',
    started: [],
    stopped: [],
    nudged: [],
    fails: false,
    opened: openDatabase(':memory:', MIGRATIONS.accounts),
  };
});

afterEach(() => {
  w.opened.close();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const runs = () => Effect.runSync(QaKitsRepository.make.pipe(Effect.provideService(Database, w.opened.db)));

// A service as a fresh start of the app makes it: only runs.db and the disk are kept.
const service = () => {
  const host: QaKitHost = {
    projects: Effect.succeed([
      { repo: REPO, project: '/workspace/web' },
      { repo: 'acme/api', project: '/workspace/api' },
    ]),
    chats: {
      ready: Effect.sync(() => w.unready),
      start: (chat) =>
        Effect.suspend(() => {
          if (w.fails) return Effect.fail(new Error('T3 is down'));
          w.started.push(chat);
          return Effect.succeed(`thread-${w.started.length}`);
        }),
      outcome: () => Effect.sync(() => w.outcome),
      nudge: (thread) => Effect.sync(() => void w.nudged.push(thread)),
      stop: (thread) => Effect.sync(() => void w.stopped.push(thread)),
      link: (thread) => `t3code://threads/env/${thread}`,
    },
    now: () => w.now,
    warn: () => {},
  };
  return QaKitsService.make(runs(), QaKitsFoldersService.make(w.home, w.workspace), host);
};

const launched = () => Bun.sleep(5);
const shown = async (s: ReturnType<typeof service>, repo = REPO) => {
  const { repos } = await Effect.runPromise(s.list);
  const found = repos.find((r) => r.repo === repo);
  if (!found) throw new Error(`${repo} is not listed`);
  return found;
};

function kit(folder: string, made: number | null, up = true): void {
  const dir = join(w.home, '.agentlab/qa', folder);
  mkdirSync(dir, { recursive: true });
  if (up) writeFileSync(join(dir, 'up.sh'), '#!/bin/sh\n');
  if (made !== null) {
    const manifest = { version: 1, repo: REPO, made, reviews: 3, upSeconds: 40, tools: [{ file: 'a', what: 'b' }] };
    writeFileSync(join(dir, 'kit.json'), JSON.stringify(manifest));
  }
}

describe('what a repository has', () => {
  test('nothing yet, and the reviews there are to learn from', async () => {
    for (const [name, note] of [
      ['review-acme-web-1-100', 'qa.md'],
      ['review-acme-web-2-100', 'qa-plan.md'],
      ['review-acme-web-3-100', 'post.json'],
      ['review-acme-api-4-100', 'qa.md'],
    ] as const) {
      const dir = join(w.workspace, '.companion/leaf/outbox', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, note), 'x');
    }
    writeFileSync(join(w.workspace, '.companion/notes.md'), 'x'); // a file among the companions' folders
    expect(await shown(service())).toEqual({ repo: REPO, reviews: 2, kit: null, run: null });
  });

  test('a kit without kit.json, or with a broken one, is made with no numbers', async () => {
    kit('acme-web', null);
    writeFileSync(join(w.home, '.agentlab/qa/acme-web/kit.json'), '{ nope');
    const { kit: found } = await shown(service());
    expect(found).toMatchObject({ reviews: null, upSeconds: null, tools: [] });
    expect(found?.made).toBeGreaterThan(0);
  });
});

describe('making', () => {
  test('one chat at a time, and a second ask finds the running one', async () => {
    const s = service();
    expect(await Effect.runPromise(s.make(REPO))).toBe('');
    expect(await Effect.runPromise(s.make('ACME/web'))).toBe('');
    expect(await Effect.runPromise(s.make('acme/api'))).toContain('one at a time');
    await launched();
    expect(w.started).toHaveLength(1);
    expect(w.started[0]).toMatchObject({ project: '/workspace/web', title: 'QA kit: acme/web' });
    expect((await shown(s)).run).toEqual({
      state: 'making',
      since: NOW,
      why: '',
      chat: 't3code://threads/env/thread-1',
    });
  });

  test('refused with no such project or no model, and a chat that does not start is failed', async () => {
    const s = service();
    expect(await Effect.runPromise(s.make('acme/none'))).toContain('No project');
    w.unready = 'no model';
    expect(await Effect.runPromise(s.make(REPO))).toBe('no model');
    w.unready = '';
    w.fails = true;
    await Effect.runPromise(s.make(REPO));
    await launched();
    expect((await shown(s)).run).toMatchObject({ state: 'failed', why: 'Its chat did not start: T3 is down' });
  });

  test('a restart keeps the run and reads its chat again', async () => {
    await Effect.runPromise(service().make(REPO));
    await launched();
    const after = service();
    expect((await shown(after)).run?.state).toBe('making');
    kit('acme-web', NOW + 1000);
    w.outcome = 'finished';
    await Effect.runPromise(after.follow);
    expect((await shown(after)).run?.state).toBe('ended');
    expect((await shown(after)).kit?.upSeconds).toBe(40);
  });

  test('a restart between the record and the chat starts it', async () => {
    Effect.runSync(
      runs().put({ repo: REPO, project: '/workspace/web', thread: '', state: 'making', why: '', startedMs: NOW }),
    );
    await Effect.runPromise(service().follow);
    expect(w.started).toHaveLength(1);
  });

  test('a chat cut by a T3 restart is told to carry on', async () => {
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await launched();
    w.outcome = 'cut';
    await Effect.runPromise(s.follow);
    expect(w.nudged).toEqual(['thread-1']);
    expect((await shown(s)).run?.state).toBe('making');
  });

  test('ended without a new kit is failed, and the old kit still counts', async () => {
    kit('acme-web', NOW - 1000);
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await launched();
    w.outcome = 'finished';
    await Effect.runPromise(s.follow);
    const after = await shown(s);
    expect(after.run).toMatchObject({ state: 'failed', why: 'Its chat ended without a new kit.' });
    expect(after.kit?.made).toBe(NOW - 1000);
  });

  test('a new kit left in .next says it is not switched', async () => {
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await launched();
    kit('acme-web.next', NOW + 1);
    w.outcome = 'finished';
    await Effect.runPromise(s.follow);
    expect((await shown(s)).run?.why).toContain('not switched');
  });

  test('a kit made after its chat had failed counts, and the run is no longer failed', async () => {
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await launched();
    w.outcome = 'finished';
    await Effect.runPromise(s.follow);
    expect((await shown(s)).run?.state).toBe('failed');
    kit('acme-web', NOW + 1);
    expect((await shown(s)).run).toMatchObject({ state: 'ended', why: '' });
  });

  test('a chat that never ran is given a while', async () => {
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await launched();
    w.outcome = 'none';
    await Effect.runPromise(s.follow);
    expect((await shown(s)).run?.state).toBe('making');
    w.now += 11 * 60_000;
    await Effect.runPromise(s.follow);
    expect((await shown(s)).run?.why).toBe('Its chat never ran.');
  });
});

describe('stop', () => {
  test('stops the chat and the run is over', async () => {
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await launched();
    expect(await Effect.runPromise(s.stop(REPO))).toBe('');
    expect(w.stopped).toEqual(['thread-1']);
    expect((await shown(s)).run?.state).toBe('ended');
    expect(await Effect.runPromise(s.make('acme/api'))).toBe('');
    await launched();
  });

  test('before the chat is there, it is stopped as it arrives', async () => {
    const s = service();
    await Effect.runPromise(s.make(REPO));
    await Effect.runPromise(s.stop(REPO));
    await launched();
    expect(w.stopped).toEqual(['thread-1']);
    expect((await shown(s)).run?.state).toBe('ended');
  });
});
