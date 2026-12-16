// The repository a run works in: the board's setting, else the agent's pick from what the issue says, its board's
// earlier runs, its name, then the model; why it picked goes on the card.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import type { Brief } from '#backend/src/features/runs/utils/pipeline.ts';
import { startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { dispatch, loudLog, PLAN, quietLog, World, type FullDispatch } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const FOUR: WorkspaceRepo[] = [
  { folder: 'companions', github: '' },
  { folder: 'shop-app', github: 'example/shop' },
  { folder: 'acme-app', github: 'example/app' },
  { folder: 'tracker', github: 'example/tracker' },
];

async function world(repos?: WorkspaceRepo[]): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  if (repos) {
    w.repos = repos;
    w.files = {
      companions: ['README.md', 'leafy/prompt.md'],
      'shop-app': ['README.md', 'src/app.tsx', 'src/table.tsx'],
      'acme-app': ['README.md', 'apps/web/src/account-manager/account-managers.tsx', 'apps/web/src/table.tsx'],
      tracker: ['README.md', 'lib/main.dart'],
    };
  }
  return w;
}

const four = () => world(FOUR);

function issue(body: string, over: Partial<Brief> = {}): FullDispatch {
  const d = dispatch();
  return { ...d, issue: { ...d.issue, body, ...over } };
}

// The run's first look: the repository it plans in and why, or why it failed.
async function picked(w: World, d = dispatch()): Promise<{ project: string; picked: string } | string> {
  await w.do('start', startRun(d));
  await w.look();
  if (w.stage(d.runId) === 'failed') return w.facts(d.runId)?.ended ?? '';
  w.hand(w.chats(d.runId).work, 'card.json', PLAN, d.runId);
  await w.look();
  const f = w.facts(d.runId);
  return { project: f?.project ?? '', picked: f?.picked ?? '' };
}

describe('the repository a run works in', () => {
  test('the only one there is, with nothing to say about it', async () => {
    const w = await world();
    expect(await picked(w)).toEqual({ project: 'app', picked: '' });
    expect(w.t3.chat('t1').project).toBe(`${w.ctx.env.workspace}/app`);
    expect(w.link.got.find((r) => r.stage === 'planning')?.picked).toBe('');
  });

  test('the setting names it by folder, path or GitHub owner/name; one not in the workspace fails the run', async () => {
    for (const [repo, folder] of [
      ['tracker', 'tracker'],
      ['/workspace/acme-app', 'acme-app'],
      ['example/app', 'acme-app'],
      ['https://github.com/example/shop', 'shop-app'],
    ]) {
      expect(await picked(await four(), dispatch({}, { repo }))).toEqual({ project: folder ?? '', picked: '' });
    }
    const w = await four();
    expect(await picked(w, dispatch({}, { repo: 'example/other' }))).toBe(
      `The repository set for it, example/other, is not in ${w.ctx.env.workspace} (there: companions, shop-app, ` +
        'acme-app, tracker). Clone it there or change the setting.',
    );
  });

  test('a file the issue names that is in one repository', async () => {
    const w = await four();
    const d = issue('The table in .../account-manager/account-managers.tsx shows the wrong totals.');
    const why = 'Picked acme-app: the issue names .../account-manager/account-managers.tsx, which is there';
    expect(await picked(w, d)).toEqual({ project: 'acme-app', picked: why });
    expect(w.link.got.find((r) => r.stage === 'planning')?.picked).toBe(why);
  });

  test('a GitHub link on the issue (a PR, a branch), or a repository it names in a comment', async () => {
    const linked = {
      ...issue('Fix it'),
      hints: { comments: [], links: ['https://github.com/example/tracker/pull/3'] },
    };
    expect(await picked(await four(), linked)).toEqual({
      project: 'tracker',
      picked: 'Picked tracker: the issue links github.com/example/tracker',
    });
    const said = { ...issue('Fix it'), hints: { comments: ['This one is for shop-app.'], links: [] } };
    expect(await picked(await four(), said)).toEqual({
      project: 'shop-app',
      picked: 'Picked shop-app: the issue names it',
    });
  });

  test('clues that point two ways are no answer: the board’s earlier runs say', async () => {
    const w = await four();
    expect(await picked(w, dispatch({ runId: 'run0' }, { repo: 'tracker' }))).toMatchObject({ project: 'tracker' });
    expect(await picked(w, issue('The src/table.tsx and apps/web/src/table.tsx headers'))).toEqual({
      project: 'tracker',
      picked: "Picked tracker: the board's last run worked there",
    });
  });

  test('the board’s name, when nothing else says', async () => {
    const d = issue('Make it faster', { board: { id: 'b1', key: 'ENG', name: 'Acme Tasks' } });
    expect(await picked(await four(), d)).toEqual({
      project: 'acme-app',
      picked: "Picked acme-app: its name is closest to the board's, Acme Tasks",
    });
  });

  test('last, the model picks one of them; any other answer fails the run, listing them', async () => {
    const w = await four();
    w.answer = '`tracker`';
    expect(await picked(w, issue('The prayer times are off by a minute', { labels: ['bug'] }))).toEqual({
      project: 'tracker',
      picked: "Picked tracker: asked the model, which read the issue and each repository's README",
    });
    const lost = await four();
    lost.answer = 'the-website';
    expect(await picked(lost, issue('Make it faster'))).toBe(
      `Couldn't tell which repository this is for (in ${lost.ctx.env.workspace}: companions, shop-app, ` +
        "acme-app, tracker). Name a file or the repository in the issue, or set the board's repository.",
    );
    expect(lost.t3.chats).toEqual([]);
  });

  test('a failed run started again picks with what the issue says now', async () => {
    const w = await four();
    expect(await picked(w, issue('Make it faster'))).toContain("Couldn't tell which repository");
    const now = { ...issue('Make it faster'), hints: { comments: ['See lib/main.dart'], links: [] } };
    expect(await picked(w, now)).toEqual({
      project: 'tracker',
      picked: 'Picked tracker: the issue names lib/main.dart, which is there',
    });
  });
});
