// What the agent's Accounts app does on T3 for the host: a project, a chat started in one on a model T3 has on, a notice.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { inAgent, type Exec } from '#packages/t3/src/cli.ts';
import { addProject, notice, startChat, startInProject } from '#packages/t3/src/host.ts';

const WORKSPACE = '/workspace/companions/leafy';

let dir = '';
let userdata = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3-host-'));
  userdata = join(dir, 'userdata');
  mkdirSync(userdata, { recursive: true });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function agent(answer: (argv: string[]) => Partial<Exec>) {
  const ran: { argv: string[]; input?: string | undefined }[] = [];
  const cli = inAgent({
    home: dir,
    workspace: WORKSPACE,
    exec: (argv, opts = {}) => {
      ran.push({ argv, input: opts.input });
      return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer(argv) });
    },
  });
  return { cli, ran };
}

const START = {
  project: WORKSPACE,
  title: 'Merge the leafy template update',
  provider: 'claudeAgent',
  model: 'claude-opus-5-5',
  prompt: 'merge it',
};

const asText = <A>(work: Effect.Effect<A, { _tag: string; why: string }>) =>
  work.pipe(
    Effect.map(String),
    Effect.catch((e) => Effect.succeed(`${e._tag}: ${e.why}`)),
  );

describe("T3 in the agent, for the host's asks", () => {
  test('a project is added; a failure is a refusal in T3s words', async () => {
    const { cli, ran } = agent(() => ({ code: 1, stderr: 'not a folder' }));
    const out = await Effect.runPromise(asText(addProject(cli, 'leafy companion', WORKSPACE)));
    expect(out).toBe('T3Refused: add a project: not a folder');
    expect(ran[0]?.argv).toEqual(['t3', 'project', 'add', '--title', 'leafy companion', WORKSPACE]);
  });

  test('a chat starts on the named model with its prompt on stdin', async () => {
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ threadId: 't1' }) }));
    expect(await Effect.runPromise(startChat(cli, START))).toBe('t1');
    expect(ran[0]?.argv).toEqual([
      't3',
      'thread',
      'start',
      '--json',
      '--title',
      'Merge the leafy template update',
      '--provider',
      'claudeAgent',
      '--model',
      'claude-opus-5-5',
      WORKSPACE,
      '-',
    ]);
    expect(ran[0]?.input).toBe('merge it');
  });

  test("T3's refusal is the failure, in its words", async () => {
    const { cli } = agent(() => ({ code: 1, stdout: JSON.stringify({ error: 'provider is disabled' }) }));
    expect(await Effect.runPromise(asText(startChat(cli, START)))).toBe(
      'T3Refused: start a chat: provider is disabled',
    );
  });
});

describe('a chat in a project made for it', () => {
  const CHAT = { project: WORKSPACE, projectTitle: 'leafy companion', title: START.title, prompt: START.prompt };

  test('the project is made first, and the chat runs on the default model the agent has on', async () => {
    writeFileSync(
      join(userdata, 'settings.json'),
      JSON.stringify({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } }),
    );
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ threadId: 't2' }) }));
    expect(await Effect.runPromise(startInProject(cli, userdata, CHAT))).toBe('t2');
    expect(ran.map((r) => r.argv.slice(0, 3))).toEqual([
      ['t3', 'project', 'add'],
      ['t3', 'thread', 'start'],
    ]);
    expect(ran[1]?.argv).toContain('claude-opus-5-5');
    expect(ran[1]?.input).toBe('merge it');
  });

  test('a T3 with no provider it can name starts no chat, and says what to turn on', async () => {
    writeFileSync(
      join(userdata, 'settings.json'),
      JSON.stringify({ providerInstances: { claudeAgent: { enabled: false }, codex: { enabled: false } } }),
    );
    const { cli, ran } = agent(() => ({}));
    const why = await Effect.runPromise(asText(startInProject(cli, userdata, CHAT)));
    expect(why).toContain('T3Refused: T3 has no enabled provider with a known model');
    expect(ran.some((r) => r.argv.includes('start'))).toBe(false);
  });
});

describe('a notice that asks the agent to act', () => {
  const TEXT = 'The disk is 95% full.';
  const TITLE = 'Disk 95% full: free space';

  // The chats T3 holds: `open` are the ones still open, `newest` the owner's newest open one ('' none).
  const chats = (newest: string, open: string[] = []) => ({
    newest: Effect.succeed(newest),
    open: (chat: string) => Effect.succeed(open.includes(chat)),
  });
  const send = (cli: ReturnType<typeof agent>['cli'], held: ReturnType<typeof chats>, chat = '') =>
    Effect.runPromise(notice(cli, { userdata, project: WORKSPACE, chats: held }, { text: TEXT, title: TITLE, chat }));

  beforeAll(() => {
    writeFileSync(
      join(userdata, 'settings.json'),
      JSON.stringify({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } }),
    );
  });

  test("it goes into the owner's newest open chat, text on stdin, and keeps nothing", async () => {
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ delivery: 'queued' }) }));
    expect(await send(cli, chats('newest'))).toEqual({ chat: 'newest', own: false });
    expect(ran).toEqual([{ argv: ['t3', 'thread', 'send', '--json', 'newest', '-'], input: TEXT }]);
  });

  test('with no open chat it starts one of its own, titled by what it is, with the notice as its prompt', async () => {
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ threadId: 'fresh' }) }));
    expect(await send(cli, chats(''))).toEqual({ chat: 'fresh', own: true });
    expect(ran.map((r) => r.argv.slice(0, 3))).toEqual([
      ['t3', 'project', 'add'],
      ['t3', 'thread', 'start'],
    ]);
    expect(ran[0]?.argv.at(-1)).toBe(WORKSPACE);
    expect(ran[1]?.argv).toContain(TITLE);
    expect(ran[1]?.argv).toContain(WORKSPACE);
    expect(ran[1]?.input).toBe(TEXT);
  });

  test('a repeat goes into the chat the first one started while it is open, before any chat of the owner', async () => {
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ delivery: 'queued' }) }));
    expect(await send(cli, chats('newest', ['fresh']), 'fresh')).toEqual({ chat: 'fresh', own: true });
    expect(ran.map((r) => r.argv.slice(0, 5))).toEqual([['t3', 'thread', 'send', '--json', 'fresh']]);
  });

  test('once that chat is settled, archived or gone the next notice starts a new one', async () => {
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ threadId: 'second' }) }));
    expect(await send(cli, chats('', []), 'fresh')).toEqual({ chat: 'second', own: true });
    expect(ran.some((r) => r.argv.includes('send'))).toBe(false);
  });

  test("a settled notice chat sends the next one to the owner's open chat when there is one", async () => {
    const { cli, ran } = agent(() => ({ stdout: JSON.stringify({ delivery: 'queued' }) }));
    expect(await send(cli, chats('newest', []), 'fresh')).toEqual({ chat: 'newest', own: false });
    expect(ran.map((r) => r.argv[4])).toEqual(['newest']);
  });

  test("T3's refusal is the failure", async () => {
    const { cli } = agent(() => ({ code: 1, stdout: JSON.stringify({ error: 'thread not found' }) }));
    expect(
      await Effect.runPromise(
        asText(
          notice(cli, { userdata, project: WORKSPACE, chats: chats('newest') }, { text: 'hi', title: 't', chat: '' }),
        ),
      ),
    ).toBe('T3Refused: send a notice: thread not found');
  });
});
