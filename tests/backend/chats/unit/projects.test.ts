// Where a new chat starts: work projects only, every route saying why (projects.ts).
import { fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Routing } from '@agentlab/core/bridge';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';

const PROJECTS: [string, string, string][] = [
  ['p1', 'Acme App', '/workspace/acme-app'],
  ['p2', 'node-api', '/workspace/acme-app/apps/node-api'],
  ['p3', 'frontend', '/workspace/acme-app/apps/frontend'],
  ['p4', 'leafy companion', '/workspace/companions/leafy'], // the companion's own folder (its NAME)
  ['p5', 'No project', '/workspace'],
];
const THREADS: [string, string, string[]][] = [
  ['p2', 'Report timeout in allocated report', ['example/app']],
  ['p2', 'Allocated report slow query', []],
  ['p3', 'Dashboard chart tooltip', []],
  ['p3', 'Dashboard chart legend', []],
  ['p4', 'Merge the leafy template', []],
  ['p4', 'Report the template merge', []],
  // enough chats that a word in a few of them is not "common"
  ...['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo'].map(
    (w): [string, string, string[]] => ['p1', `Chore ${w}`, []],
  ),
];

beforeEach(async () => {
  await fresh();
  projects.useProfiles(null);
});
afterEach(() => {
  projects.useProfiles(null);
  t3.useFetch(undefined);
});

// The agent's Accounts answering the routing read with these projects and chats.
function agentRoutes(): void {
  const routing: Routing = {
    projects: PROJECTS.map(([id, title, root]) => ({ id, title, root })),
    chats: THREADS.map(([project, title, repos]) => ({ project, title, repos })),
  };
  const agent = (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
    Promise.resolve(Response.json(routing));
  t3.useFetch(agent as typeof fetch);
  setSettings({ default_project: '/workspace/acme-app' });
}

test('each project has a kind', () => {
  expect(projects.kindOf('node-api', '/workspace/acme-app/apps/node-api')).toBe('work');
  expect(projects.kindOf('leafy companion', '/workspace/companions/leafy')).toBe('home');
  expect(projects.kindOf('No project', '/workspace')).toBe('none');
  expect(projects.kindOf('x', '/workspace/')).toBe('none');
});

test("the companion's own name never routes to its own folder", async () => {
  agentRoutes();
  const r = await projects.route('task', '@Leafy why is the leafy report slow?', 'Leafy: looking');
  expect(r.project).not.toBe('/workspace/companions/leafy');
  // its folder is no work project: naming it, or the folderless one, leads to the default
  expect((await projects.route('task', 'the leafy template merge')).project).toBe('/workspace/acme-app');
  expect((await projects.route('task', 'check No project')).project).toBe('/workspace/acme-app');
});

test('a named project wins and says so', async () => {
  agentRoutes();
  expect(await projects.route('task', 'Leafy, check the node-api timeout')).toEqual(
    projects.made('/workspace/acme-app/apps/node-api', 'named', 'the ask names "node-api"'),
  );
});

test('the thread and topic each route with their reason', async () => {
  agentRoutes();
  expect((await projects.route('task', 'look at this', 'Ali: the frontend build broke')).by).toBe('thread');
  const topic = await projects.route('task', 'the allocated report is slow again');
  expect([topic.project, topic.by]).toEqual(['/workspace/acme-app/apps/node-api', 'topic']);
});

test('nothing named goes to the default work project', async () => {
  agentRoutes();
  expect(await projects.route('task', 'what do you think?')).toEqual(
    projects.made('/workspace/acme-app', 'default', 'nothing named a project'),
  );
  expect((await projects.route('errand', 'invoices from node-api')).by).toBe('default'); // paperwork is not read for one
});

test('a default set to a companion folder is not used', async () => {
  agentRoutes();
  setSettings({ default_project: '/workspace/companions/leafy' });
  expect((await projects.route('task', 'hello')).project).toBe('/workspace/acme-app');
});

test("a review goes to its repository's project or a checkout", async () => {
  agentRoutes();
  expect(await projects.route('review', '', '', 'Example/app')).toEqual(
    projects.made('/workspace/acme-app/apps/node-api', 'repo', 'Example/app'),
  );
  const other = await projects.route('review', '', '', 'someone/else');
  expect([other.project, other.by]).toEqual(['/workspace/acme-app', 'checkout']);
});

test('an unreadable T3 still routes to the default', async () => {
  projects.useProfiles(() => {
    throw Object.assign(new Error('database is locked'), { name: 'SQLiteError' });
  });
  const r = await projects.route('task', 'node-api');
  expect([r.by, r.why]).toEqual(['default', 'T3 unreadable (SQLiteError)']);
});

test('an agent that cannot answer routes to the default', async () => {
  const agent = (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
    Promise.resolve(Response.json({ error: 'T3 is down' }, { status: 502 }));
  t3.useFetch(agent as typeof fetch);
  const r = await projects.route('task', 'node-api');
  expect(r.by).toBe('default');
  expect(r.why).toStartWith('T3 unreadable');
});

test('unknown routes and purposes are refused', async () => {
  expect(() => projects.made('/workspace/x', 'guess' as never, '')).toThrow();
  const refused = await projects.route('chat' as never).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(Error);
});

test('by name only, words a thread or a topic shares with another project do not move the ask there', async () => {
  agentRoutes();
  const thread = ['task', 'look at this', 'Ali: the frontend build broke'] as const;
  expect((await projects.route(...thread)).by).toBe('thread');
  expect(await projects.route(...thread, '', true)).toEqual(
    projects.made('/workspace/acme-app', 'default', 'nothing named a project'),
  );
  const topic = await projects.route('task', 'the allocated report is slow again', '', '', true);
  expect(topic.by).toBe('default');
  // a name in the ask still routes
  expect((await projects.route('task', 'check the node-api timeout', '', '', true)).by).toBe('named');
});
