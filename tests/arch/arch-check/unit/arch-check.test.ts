import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AGENT_CHAT_OWNERS, check, report, type Rule, type Violation } from '#scripts/arch-check.ts';

const roots: string[] = [];

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'arch-check-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

// a role file that follows the conventions: one Context.Service class with its tag, a make and a static layer
const klass = (feature: string, name: string, body = ''): string =>
  `import { Context, Effect, Layer } from 'effect';\n${body}export class ${name} extends Context.Service<${name}, object>()('agentlab/${feature}/${name}', {\n  make: Effect.succeed({}),\n}) {\n  static readonly layer = Layer.effect(this, this.make);\n}\n`;

const index = (feature: string, name: string): string =>
  `export { ${name}Layer } from './service.ts';\n// ${feature}\n`;

// a feature in the target shape: service, index with its layer
const feature = (app: string, name: string, Class: string): Record<string, string> => ({
  [`apps/${app}/src/features/${name}/service.ts`]: klass(name, `${Class}Service`),
  [`apps/${app}/src/features/${name}/index.ts`]: index(name, Class),
});

// only the given rules, as `rule file`
const rules = (found: Violation[], ...only: Rule[]): string[] =>
  found
    .filter((v) => only.length === 0 || only.includes(v.rule))
    .map((v) => `${v.rule} ${v.file}`)
    .toSorted();

const whys = (found: Violation[], rule: Rule): string[] => found.filter((v) => v.rule === rule).map((v) => v.why);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('a tree in the target layout has no violation', () => {
  const r = tree({
    'apps/backend/src/entry/gate.ts':
      "import { SessionsLayer } from '@/features/sessions/index.ts';\nexport { SessionsLayer };\n",
    ...feature('backend', 'sessions', 'Sessions'),
    'apps/backend/src/features/sessions/repository.ts': klass(
      'sessions',
      'SessionsRepository',
      "import { Database } from '@/core/database.ts';\nexport const SESSIONS = 'table';\n",
    ),
    'apps/backend/src/core/database.ts': klass('core', 'Database'),
    'apps/backend/src/core/utils/text.ts': 'export const t = 1;\n',
    'apps/backend/src/core/errors.ts': "export class Failed extends Schema.TaggedError<Failed>()('Failed', {}) {}\n",
    'apps/agentctl/src/main.ts': 'export {};\n',
    ...feature('agentctl', 'stacks', 'Stacks'),
    'apps/local/src/main.ts': 'export {};\n',
    'apps/web/src/app/main.tsx': 'export {};\n',
    'apps/web/src/features/home/index.ts': 'export {};\n',
    'apps/web/src/shared/x.ts': 'export {};\n',
  });
  expect(check(r)).toEqual([]);
});

test('an app of the old list, and each file loose in its src, are violations', () => {
  const r = tree({
    'apps/hub/src/main.ts': 'export {};\n',
    'apps/hub/src/db/x.ts': 'export {};\n',
    'apps/hub/src/core/a.ts': 'export {};\n',
    'apps/web/src/main.tsx': 'export {};\n',
    'apps/local/src/build.ts': 'export {};\n',
  });
  expect(rules(check(r), 'extra-app', 'loose-file')).toEqual([
    'extra-app apps/hub',
    'loose-file apps/hub/src/db/x.ts',
    'loose-file apps/hub/src/main.ts',
    'loose-file apps/local/src/build.ts',
    'loose-file apps/web/src/main.tsx',
  ]);
});

test('console in backend code is a violation, a comment about it is not', () => {
  const r = tree({
    'apps/backend/src/core/a.ts': "// never console.log here\nexport const f = () => console.log('x');\n",
    'apps/backend/src/core/b.ts': "export const ok = 'evlog';\n",
    'apps/agentctl/src/core/c.ts': "export const f = () => console.log('a cli prints');\n",
    'packages/platform/src/log.ts': 'export const g = () => console.error(1);\n',
  });
  expect(rules(check(r), 'console')).toEqual([
    'console apps/backend/src/core/a.ts',
    'console packages/platform/src/log.ts',
  ]);
});

test('a raw chat.post outside channels is a violation, with no ceiling (a conversation may open its head thread)', () => {
  const r = tree({
    'apps/backend/src/features/channels/utils/send.ts': 'export const f = (chat) => chat.post(1);\n',
    'apps/backend/src/features/conversations/utils/a.ts': 'export const f = (chat) => chat.startThread(1);\n',
    'apps/backend/src/features/conversations/utils/b.ts': 'export const f = (chat) => chat.post(1);\n',
    'apps/backend/src/features/outbox/utils/c.ts': 'export const f = (chat) => chat.post(1);\n',
    'apps/backend/src/features/reviews/utils/new.ts': 'export const f = (chat) => chat.post(1);\n',
    'apps/backend/src/features/reviews/utils/join.ts': '// chat.post(x)\nexport const f = (chat) => 1;\n',
    'apps/backend/src/features/reviews/utils/card.ts': 'export const f = (chat) => [chat.post(1), chat.post(2)];\n',
    // a thread opened or a message posted straight through the client is a raw post too
    'apps/backend/src/features/reviews/utils/opens.ts': 'export const f = (chat) => chat.startThread(1);\n',
    'apps/backend/src/features/reviews/utils/direct.ts': 'export const f = (s) => s.client.chat.postMessage(1);\n',
  });
  expect(rules(check(r), 'raw-post')).toEqual([
    'raw-post apps/backend/src/features/conversations/utils/b.ts',
    'raw-post apps/backend/src/features/outbox/utils/c.ts',
    'raw-post apps/backend/src/features/reviews/utils/card.ts',
    'raw-post apps/backend/src/features/reviews/utils/direct.ts',
    'raw-post apps/backend/src/features/reviews/utils/new.ts',
    'raw-post apps/backend/src/features/reviews/utils/opens.ts',
  ]);
});

test('a note or a file posted raw outside channels is a raw post too, a comment about it is not', () => {
  const r = tree({
    'apps/backend/src/features/channels/utils/send.ts': 'export const f = (chat) => chat.noteOnly(1);\n',
    'apps/backend/src/features/reviews/utils/note.ts': 'export const f = (chat) => chat.noteOnly(1, 2, 3);\n',
    'apps/backend/src/features/reviews/utils/file.ts': 'export const f = (chat) => chat.upload(1, 2);\n',
    'apps/backend/src/features/reviews/utils/comment.ts': '// chat.noteOnly(x) chat.upload(y)\nexport const f = 1;\n',
  });
  expect(rules(check(r), 'raw-post')).toEqual([
    'raw-post apps/backend/src/features/reviews/utils/file.ts',
    'raw-post apps/backend/src/features/reviews/utils/note.ts',
  ]);
});

test('a message built without an audience, or cast into one, is a violation; a comment about it is not', () => {
  const from = "import { send, note, type Outgoing } from '@/features/channels/index.ts';\n";
  const r = tree({
    'apps/backend/src/features/reviews/utils/ok.ts': `${from}export const f = (to) => send({ source: 'x', audience: 'owner', ...to });\n`,
    'apps/backend/src/features/reviews/utils/spread.ts': `${from}export const f = (aim) => send({ source: 'x', ...aim });\n`,
    'apps/backend/src/features/reviews/utils/bare.ts': `${from}export const f = () => send({ source: 'x', channel: 'C1', thread: null });\n`,
    // an audience that is only inside a nested object is no audience of the message
    'apps/backend/src/features/reviews/utils/nested.ts': `${from}export const f = () => send({ source: 'x', post: { audience: 'owner' } });\n`,
    'apps/backend/src/features/reviews/utils/note.ts': `${from}export const f = () => note({ channel: 'C1', thread: null, line: 'x' });\n`,
    'apps/backend/src/features/reviews/utils/cast.ts': `${from}export const f = (m) => m as Outgoing;\n`,
    'apps/backend/src/features/reviews/utils/comment.ts': `${from}// send({ source: 'x' }) and m as Outgoing are in a comment\nexport const f = 1;\n`,
    // a spread of what the resolver gives is an Aim; a spread of anything else, or one beside a channel of its own, is not
    'apps/backend/src/features/reviews/utils/resolved.ts': `${from}export const f = async (c, t) => send({ source: 'x', ...(await c.aim(t, 'owner')) });\n`,
    'apps/backend/src/features/reviews/utils/at.ts': `${from}export const f = () => send({ source: 'x', ...aimAt('C1', null, 'owner') });\n`,
    'apps/backend/src/features/reviews/utils/base.ts': `${from}export const f = (base) => send({ ...base, channel: 'C1', thread: null });\n`,
    'apps/backend/src/features/reviews/utils/override.ts': `${from}export const f = (to) => send({ ...to, channel: 'C1' });\n`,
    'apps/backend/src/features/reviews/utils/other.ts': `${from}export const f = (x) => send({ source: 'x', ...x.pick(1) });\n`,
    // a stream's own send is no message
    'apps/backend/src/features/deps/utils/stream.ts': 'export const f = (send) => send({ type: "found" });\n',
  });
  expect(rules(check(r), 'send-audience')).toEqual([
    'send-audience apps/backend/src/features/reviews/utils/bare.ts',
    'send-audience apps/backend/src/features/reviews/utils/base.ts',
    'send-audience apps/backend/src/features/reviews/utils/cast.ts',
    'send-audience apps/backend/src/features/reviews/utils/nested.ts',
    'send-audience apps/backend/src/features/reviews/utils/note.ts',
    'send-audience apps/backend/src/features/reviews/utils/other.ts',
    'send-audience apps/backend/src/features/reviews/utils/override.ts',
  ]);
});

test('a feature that picks the owner or an asker chat itself is a violation; channels, conversations and a comment are not', () => {
  const r = tree({
    'apps/backend/src/features/channels/utils/audience.ts': 'export const f = (chat, c) => chat.dmOwner(c);\n',
    'apps/backend/src/features/conversations/utils/audience.ts': 'export const f = (chat, u) => chat.openDm(u);\n',
    'apps/backend/src/features/posts/utils/dm.ts': 'export const f = (chat, c) => chat.dmOwner(c);\n',
    'apps/backend/src/features/posts/utils/open.ts': 'export const f = (s, u) => s.openDm(u);\n',
    'apps/backend/src/features/cases/utils/spot.ts': 'export const f = (t) => ownerSpot(t);\n',
    'apps/backend/src/features/cases/utils/comment.ts':
      '// chat.dmOwner(x) and openDm(u) are in a comment\nexport const f = 1;\n',
    // the resolver's other owner-chat names
    'apps/backend/src/features/cases/utils/slack-dm.ts': 'export const f = (c) => c.slackOwnerDm();\n',
    'apps/backend/src/features/cases/utils/owner-dm.ts': 'export const f = (c, ch) => c.ownerDm(ch);\n',
    // an owner or asker aim built by hand from a channel (send, note or a bare object), whatever else it spreads
    'apps/backend/src/features/posts/utils/owner-literal.ts':
      "export const f = (task) => send({ channel: task.channel, thread: task.thread_ts, audience: 'owner' });\n",
    'apps/backend/src/features/posts/utils/asker-literal.ts':
      "export const f = (dm, thread, who) => ({ channel: dm, thread, audience: 'asker', person: who });\n",
    'apps/backend/src/features/posts/utils/shorthand.ts':
      "export const f = (channel, thread) => ({ channel, thread, audience: 'owner' });\n",
    'apps/backend/src/features/posts/utils/dynamic.ts':
      'export const f = (channel, thread, audience) => ({ channel, thread, audience: audience });\n',
    // a place everyone in it reads, the resolver's aims and a type's field are fine
    'apps/backend/src/features/posts/utils/thread-literal.ts':
      "export const f = (channel, thread) => ({ channel, thread, audience: 'thread' });\n",
    'apps/backend/src/features/posts/utils/resolved.ts':
      "export const f = (c, t) => send({ ...c.ownerAim({ app: 'slack' }), source: 'x', title: t });\n",
    'apps/backend/src/features/posts/utils/at.ts': "export const f = (ch, ts) => ({ ...aimAt(ch, ts, 'owner') });\n",
    'apps/backend/src/features/channels/utils/own.ts':
      "export const f = (channel, thread) => ({ channel, thread, audience: 'owner' });\n",
  });
  expect(rules(check(r), 'place-pick')).toEqual([
    'place-pick apps/backend/src/features/cases/utils/owner-dm.ts',
    'place-pick apps/backend/src/features/cases/utils/slack-dm.ts',
    'place-pick apps/backend/src/features/cases/utils/spot.ts',
    'place-pick apps/backend/src/features/posts/utils/asker-literal.ts',
    'place-pick apps/backend/src/features/posts/utils/dm.ts',
    'place-pick apps/backend/src/features/posts/utils/dynamic.ts',
    'place-pick apps/backend/src/features/posts/utils/open.ts',
    'place-pick apps/backend/src/features/posts/utils/owner-literal.ts',
    'place-pick apps/backend/src/features/posts/utils/shorthand.ts',
  ]);
});

test('a review is requested and its state written by the reviews service alone', () => {
  const r = tree({
    'apps/backend/src/features/reviews/index.ts': 'export {};\n',
    // the service's own files: they queue the job and move the state
    'apps/backend/src/features/reviews/utils/queue.ts':
      "import { reviewJob } from '@/x';\njobs.enqueue(reviewJob, {});\n",
    // the request asks queue.ts; it never queues itself
    'apps/backend/src/features/reviews/utils/request.ts':
      "import { reviewJob } from '@/x';\nexport const f = () => jobs.enqueue(reviewJob, {});\n",
    'apps/backend/src/features/reviews/utils/lifecycle.ts': 'e.state = moveReview(e.state, to);\n',
    // another file of the service: it asks, it never queues or writes the state
    'apps/backend/src/features/reviews/utils/other.ts':
      "import { batchJob } from '@/x';\nexport const f = (e) => { jobs.enqueue(batchJob, {}); e.state = 'failed'; };\n",
    'apps/backend/src/features/reviews/utils/comment.ts':
      '// jobs.enqueue(reviewJob) and e.state = x are in a comment\nexport {};\n',
    // outside the service
    'apps/backend/src/features/watches/index.ts': 'export {};\n',
    'apps/backend/src/features/watches/utils/queues.ts':
      "import { reviewJob } from '@/features/reviews/index.ts';\nexport const f = () => jobs.enqueue(reviewJob, {});\n",
    'apps/backend/src/features/watches/utils/own.ts':
      'const reviewJob = (d) => ({ d });\nexport const f = (d) => d.jobs.add(1, 2, reviewJob(d));\n',
    'apps/backend/src/features/watches/utils/state.ts': "export const f = (e) => moveReview(e.state, 'failed');\n",
    'apps/backend/src/features/watches/utils/rows.ts': 'export const f = (db) => db.update(reviews).set({}).run();\n',
    'apps/backend/src/features/watches/utils/status.ts':
      'export const f = (e) => chat.update(e.channel, e.msg, statusNote(e));\n',
    'apps/backend/src/features/tasks/index.ts': 'export {};\n',
    'apps/backend/src/features/tasks/repository.ts': 'export const f = (db) => db.insert(reviews).values({}).run();\n',
  });
  expect(rules(check(r), 'review-service')).toEqual([
    'review-service apps/backend/src/features/reviews/utils/other.ts',
    'review-service apps/backend/src/features/reviews/utils/other.ts',
    'review-service apps/backend/src/features/reviews/utils/request.ts',
    'review-service apps/backend/src/features/watches/utils/queues.ts',
    'review-service apps/backend/src/features/watches/utils/rows.ts',
    'review-service apps/backend/src/features/watches/utils/state.ts',
    'review-service apps/backend/src/features/watches/utils/status.ts',
  ]);
});

test('a T3 chat is opened, settled and made active by chat-state alone', () => {
  const r = tree({
    'apps/backend/src/features/chat-state/index.ts': 'export {};\n',
    'apps/backend/src/features/chat-state/utils/manager.ts': 'export const f = () => t3.settle(a);\n',
    'apps/backend/src/features/chats/index.ts': 'export {};\n',
    'apps/backend/src/features/chats/utils/own.ts': 'export const f = () => t3.startThread(a);\n',
    'apps/backend/src/features/cases/index.ts': 'export {};\n',
    'apps/backend/src/features/cases/utils/a.ts': 'export const f = () => t3.settle(a);\n',
    'apps/backend/src/features/cases/utils/b.ts': 'export const f = () => bridgeClient.unsettle(a);\n',
    'apps/backend/src/features/cases/utils/c.ts': 'export const f = () => t3.startThread(a);\n',
    // another way to open a chat or to settle one: a chats client, a deps' t3, a call of the client, an import
    'apps/backend/src/features/cases/utils/e.ts': 'export const f = () => chats.start(a, b, c);\n',
    'apps/backend/src/features/cases/utils/f.ts': 'export const f = (d: D) => d.t3.settle(a);\n',
    'apps/backend/src/features/cases/utils/g.ts': 'export const f = () => t3().start({ a });\n',
    'apps/backend/src/features/cases/utils/h.ts':
      "import { startThread as open } from '@/features/chats/utils/bridge-client.ts';\nexport const f = open;\n",
    // a read, another object's settle, and a comment are not a chat's state changing
    'apps/backend/src/features/cases/utils/d.ts':
      '// t3.settle(a)\nexport const f = () => [t3.hasOpenRun(a), thing.settle(a), chat.startThread(a)];\n',
  });
  expect(rules(check(r), 'chat-state')).toEqual([
    'chat-state apps/backend/src/features/cases/utils/a.ts',
    'chat-state apps/backend/src/features/cases/utils/b.ts',
    'chat-state apps/backend/src/features/cases/utils/c.ts',
    'chat-state apps/backend/src/features/cases/utils/e.ts',
    'chat-state apps/backend/src/features/cases/utils/f.ts',
    'chat-state apps/backend/src/features/cases/utils/g.ts',
    'chat-state apps/backend/src/features/cases/utils/h.ts',
  ]);
});

test('the agent-side chat owners are exactly the files of its own watch, mention, run and QA kit records', () => {
  const body = 'export const f = () => [chats.start(a, b, c), d.t3.settle(a), t3.settle(a)];\n';
  const r = tree({
    'apps/backend/src/features/watches/index.ts': 'export {};\n',
    'apps/backend/src/features/watches/utils/check-chats.ts': body,
    'apps/backend/src/features/watches/utils/engine.ts': body,
    'apps/backend/src/features/mentions/index.ts': 'export {};\n',
    'apps/backend/src/features/mentions/service.ts': body,
    'apps/backend/src/features/mentions/utils/run.ts': body,
    'apps/backend/src/features/runs/index.ts': 'export {};\n',
    'apps/backend/src/features/runs/utils/effects.ts': body,
  });
  expect([...AGENT_CHAT_OWNERS].toSorted()).toEqual([
    'mentions/service.ts',
    'qa-kits/service.ts',
    'runs/utils/effects.ts',
    'watches/utils/check-chats.ts',
  ]);
  expect(rules(check(r), 'chat-state')).toEqual([
    'chat-state apps/backend/src/features/mentions/utils/run.ts',
    'chat-state apps/backend/src/features/mentions/utils/run.ts',
    'chat-state apps/backend/src/features/mentions/utils/run.ts',
    'chat-state apps/backend/src/features/watches/utils/engine.ts',
    'chat-state apps/backend/src/features/watches/utils/engine.ts',
    'chat-state apps/backend/src/features/watches/utils/engine.ts',
  ]);
});

test('what the agent and the triage model are told is composed in the briefs feature alone', () => {
  const sentence = 'You sent nothing to Alex this turn, so send it now through the outbox if there is anything to say.';
  const r = tree({
    'apps/backend/src/features/briefs/index.ts': 'export {};\n',
    'apps/backend/src/features/briefs/utils/kinds.ts': `export const f = () => t3.send(a, '${sentence}');\n`,
    'apps/backend/src/features/tasks/index.ts': 'export {};\n',
    'apps/backend/src/features/tasks/utils/a.ts': `export const f = () => t3.send(a, '${sentence}');\n`,
    'apps/backend/src/features/tasks/utils/b.ts': `export const f = () => d.t3.triage(\`Is this a question? \${x}: ${sentence}\`);\n`,
    'apps/backend/src/features/tasks/utils/c.ts': `export const LIMIT_NUDGE =\n  '${sentence}';\n`,
    'apps/backend/src/features/tasks/utils/d.ts': `export const f = () => t3.send(a, 'You sent ' + b.slice(0, 40) + '${sentence}');\n`,
    // a sentence in a variable, a helper of the file, a list, or handed to the tasks and cases entry points
    'apps/backend/src/features/tasks/utils/e.ts': `export function f() {\n  const msg = \`Hi \${who}: ${sentence}\`;\n  return t3.send(a, msg);\n}\n`,
    'apps/backend/src/features/tasks/utils/g.ts': `function words(x) {\n  return 'You sent ' + x + ' ${sentence}';\n}\nexport const f = (x) => chats.send(a, words(x));\n`,
    'apps/backend/src/features/tasks/utils/h.ts': `const words = (x) => \`\${x}: ${sentence}\`;\nexport const f = (x) => chatState.open(k, p, 'T', words(x));\n`,
    'apps/backend/src/features/tasks/utils/i.ts': `export function f() {\n  let msg = 'ok';\n  msg += ' ${sentence}';\n  return tasks.followUp(task, msg);\n}\n`,
    'apps/backend/src/features/tasks/utils/j.ts': `export const f = (task) => cases.ask(task, '${sentence}', null, ts);\n`,
    // a brief from the builder, a short word, a comment, a sentence that is not sent and a call's own argument are not
    // prompt text of its own
    'apps/backend/src/features/cases/index.ts': 'export {};\n',
    'apps/backend/src/features/cases/utils/a.ts':
      "export const f = () => [t3.send(a, briefs.nudge(who, folder)), t3.send(a, 'continue'), t3.start(w, 'Title', briefs.task(t))];\n",
    'apps/backend/src/features/cases/utils/b.ts': `// t3.send(a, '${sentence}')\nexport const note = '${sentence}';\n`,
    'apps/backend/src/features/cases/utils/c.ts': `export function f() {\n  const ts = keep(task, '${sentence}');\n  const title = \`Revise \${a} on \${b}\`;\n  return tasks.followUp(task, briefs.x(), ts, title);\n}\n`,
    // the review prompts keep their named constants
    'apps/backend/src/features/reviews/index.ts': 'export {};\n',
    'apps/backend/src/features/reviews/utils/prompts.ts': `export const NUDGE = '${sentence}';\nexport const NEW_NUDGE = '${sentence}';\n`,
    'apps/backend/src/features/reviews/utils/finish.ts':
      "export const f = () => t3.send(a, NUDGE.replaceAll('{box}', b));\n",
  });
  expect(rules(check(r), 'prompt-text')).toEqual([
    'prompt-text apps/backend/src/features/reviews/utils/prompts.ts',
    'prompt-text apps/backend/src/features/tasks/utils/a.ts',
    'prompt-text apps/backend/src/features/tasks/utils/b.ts',
    'prompt-text apps/backend/src/features/tasks/utils/c.ts',
    'prompt-text apps/backend/src/features/tasks/utils/d.ts',
    'prompt-text apps/backend/src/features/tasks/utils/e.ts',
    'prompt-text apps/backend/src/features/tasks/utils/g.ts',
    'prompt-text apps/backend/src/features/tasks/utils/h.ts',
    'prompt-text apps/backend/src/features/tasks/utils/i.ts',
    'prompt-text apps/backend/src/features/tasks/utils/j.ts',
  ]);
});

test('code imports through an alias, never a path that climbs out of its folder', () => {
  const r = tree({
    'apps/backend/src/features/sessions/index.ts': 'export {};\n',
    'apps/backend/src/features/sessions/utils/y.ts': "import './z.ts';\nimport '@/core/x.ts';\n",
    'apps/backend/src/features/sessions/utils/z.ts': "import '../../../core/x.ts';\nexport {};\n",
    'apps/backend/src/core/x.ts': 'export {};\n',
    'tests/backend/sessions/unit/a.test.ts':
      "import '../../support/x.ts';\nimport '#tests/backend/support/x.ts';\nmock.module('../../support/y.ts', () => ({}));\n",
    'tests/backend/sessions/unit/b.test.ts': 'const s = "import \'../../support/x.ts\';";\nexport { s };\n',
    'tests/backend/support/x.ts': 'export {};\n',
  });
  expect(rules(check(r), 'relative-import')).toEqual([
    'relative-import apps/backend/src/features/sessions/utils/z.ts',
    'relative-import tests/backend/sessions/unit/a.test.ts',
    'relative-import tests/backend/sessions/unit/a.test.ts',
  ]);
});

test('an entry composes only the features its target serves, and a feature is imported only through its index', () => {
  const r = tree({
    'apps/backend/src/entry/gate.ts':
      "import '@/features/sessions/index.ts';\nimport '@/features/runs/index.ts';\nimport '@/features/sessions/service.ts';\n",
    ...feature('backend', 'sessions', 'Sessions'),
    ...feature('backend', 'runs', 'Runs'),
    'apps/backend/src/features/runs/uses.ts': "import './utils/x.ts';\nimport '@/features/sessions/utils/y.ts';\n",
    'apps/backend/src/features/runs/utils/x.ts': 'export {};\n',
    'apps/backend/src/features/sessions/utils/y.ts': 'export {};\n',
  });
  expect(rules(check(r), 'deep-import', 'entry-import')).toEqual([
    'deep-import apps/backend/src/entry/gate.ts',
    'deep-import apps/backend/src/features/runs/uses.ts',
    'entry-import apps/backend/src/entry/gate.ts',
  ]);
});

test("a CLI's main.ts and commands reach another feature's command.ts, and nothing else deep", () => {
  const r = tree({
    'apps/agentctl/src/main.ts': "import '@/features/apply/command.ts';\nimport '@/features/apply/utils/x.ts';\n",
    'apps/agentctl/src/features/apply/command.ts': 'export {};\n',
    'apps/agentctl/src/features/apply/utils/x.ts': 'export {};\n',
    'apps/agentctl/src/features/doctor/command.ts': "import '@/features/apply/command.ts';\n",
    'apps/agentctl/src/features/doctor/utils/y.ts': "import '@/features/apply/command.ts';\n",
  });
  expect(rules(check(r), 'deep-import')).toEqual([
    'deep-import apps/agentctl/src/features/doctor/utils/y.ts',
    'deep-import apps/agentctl/src/main.ts',
  ]);
});

test("a target's own folder in a feature is unmerged, and its entry may not use the feature it does not serve", () => {
  const r = tree({
    'apps/backend/src/entry/agent-tools/channel.ts': "import '@/features/watches/agent-tools/index.ts';\n",
    'apps/backend/src/entry/hub.ts':
      "import '@/features/watches/hub/index.ts';\nimport '@/features/watches/hub/service.ts';\n",
    'apps/backend/src/features/watches/agent-tools/index.ts': 'export {};\n',
    'apps/backend/src/features/watches/hub/index.ts': 'export {};\n',
  });
  expect(rules(check(r), 'deep-import', 'entry-import', 'unmerged')).toEqual([
    'deep-import apps/backend/src/entry/hub.ts',
    'entry-import apps/backend/src/entry/hub.ts',
    'entry-import apps/backend/src/entry/hub.ts',
    'unmerged apps/backend/src/features/watches/agent-tools',
    'unmerged apps/backend/src/features/watches/hub',
  ]);
});

test('an entry is one file, no feature imports an entry, core imports nothing above it, only an entry runs an Effect', () => {
  const r = tree({
    'apps/backend/src/entry/hub.ts': "import '@/features/people/index.ts';\nEffect.runPromise(main);\n",
    'apps/backend/src/entry/hub/server.ts': "import '@/features/people/index.ts';\n",
    'apps/backend/src/entry/agent-tools/watch.ts': 'export {};\n',
    'apps/backend/src/entry/agent-tools/worker/index.ts': 'export {};\n',
    'apps/backend/src/features/people/index.ts': 'export {};\n',
    'apps/backend/src/features/people/service.ts':
      "import '@/entry/hub.ts';\nexport const a = () => Effect.runPromise(x);\nexport const b = () => Effect.runSync(x);\n// Effect.runSync in a comment\n",
    'apps/backend/src/features/people/jobs.ts': 'export const d = () => runtime.runFork(x);\n',
    'apps/backend/src/core/database.ts': "import '@/features/people/index.ts';\nimport '@/entry/hub.ts';\n",
    'apps/backend/src/core/migrate/hub.ts': "import '@/features/people/index.ts';\n",
  });
  expect(rules(check(r), 'entry-folder', 'layer-up', 'run-effect')).toEqual([
    'entry-folder apps/backend/src/entry/agent-tools/worker/index.ts',
    'entry-folder apps/backend/src/entry/hub/server.ts',
    'layer-up apps/backend/src/core/database.ts',
    'layer-up apps/backend/src/core/database.ts',
    'layer-up apps/backend/src/core/migrate/hub.ts',
    'layer-up apps/backend/src/features/people/service.ts',
    'run-effect apps/backend/src/features/people/jobs.ts',
    'run-effect apps/backend/src/features/people/service.ts',
    'run-effect apps/backend/src/features/people/service.ts',
  ]);
});

test('effect-io counts I/O outside an Effect, and not inside one or in a pure function', () => {
  const r = tree({
    'apps/backend/src/core/a.ts':
      "import { Effect } from 'effect';\nimport { mkdirSync } from 'node:fs';\nexport const bad = () => mkdirSync('x');\nexport const good = Effect.tryPromise(() => fetch('/x'));\nexport const alsoBad = async () => fetch('/y');\n",
    'apps/backend/src/core/b.ts':
      "export const pure = (a: string) => a.split('/').map((p) => p.trim());\nexport const re = /fetch\\(/.test('fetch(');\n",
    'apps/agentctl/src/core/c.ts':
      "export const run = () => Bun.spawnSync(['ls']);\nexport const t = setInterval(() => 1, 5);\n",
    'packages/t3/src/d.ts': "export const open = () => new Database('x');\n",
  });
  expect(whys(check(r), 'effect-io')).toEqual([
    'fs write: mkdirSync( outside an Effect',
    'fetch: fetch( outside an Effect',
    'process: Bun.spawnSync( outside an Effect',
    'timer: setInterval( outside an Effect',
    'sqlite: new Database( outside an Effect',
  ]);
});

test('effect-feature wants a service class with a layer, a repository on Database and a controller of Effects', () => {
  const r = tree({
    'apps/backend/src/features/runs/index.ts': index('runs', 'Runs'),
    'apps/backend/src/features/runs/service.ts': 'export class RunsService {}\n',
    'apps/backend/src/features/runs/repository.ts': klass('runs', 'RunsRepository'),
    'apps/backend/src/features/runs/controller.ts':
      "import { Context, Layer } from 'effect';\nexport class RunsController extends Context.Service<RunsController, object>()('agentlab/runs/RunsController', { make: 1 }) {\n  static readonly layer = Layer.empty;\n  go = async () => fetch('/x').then((r) => r);\n}\n",
    'apps/backend/src/features/boards/utils/names.ts': 'export {};\n',
    'apps/agentctl/src/features/stacks/command.ts': 'export {};\n',
    'apps/backend/src/core/plain.ts': 'export const x = 1;\n',
  });
  const found = check(r);
  expect(
    found
      .filter((v) => v.rule === 'effect-feature')
      .map((v) => `${v.file}: ${v.why}`)
      .toSorted(),
  ).toEqual([
    'apps/agentctl/src/features/stacks/command.ts: declares no Context.Service class',
    'apps/agentctl/src/features/stacks: the feature has no service',
    'apps/backend/src/core/plain.ts: shared infrastructure is a Context.Service class with a static layer',
    'apps/backend/src/features/boards: the feature has no service',
    'apps/backend/src/features/runs/controller.ts: 2 promise chains, async functions or awaits around its services',
    'apps/backend/src/features/runs/repository.ts: its repository does not use the shared Database service',
    'apps/backend/src/features/runs/service.ts: declares no Context.Service class',
  ]);
});

test('effect-errors counts what a service or repository throws, and an error that is not tagged', () => {
  const r = tree({
    ...feature('backend', 'runs', 'Runs'),
    'apps/backend/src/features/runs/repository.ts': `${klass('runs', 'RunsRepository', "import { Database } from '@/core/database.ts';\n")}export const f = () => { throw new Error('x'); };\n`,
    'apps/backend/src/features/runs/errors.ts':
      "export class Bad extends Error {}\nexport class Good extends Schema.TaggedError<Good>()('Good', {}) {}\n",
    'apps/backend/src/features/runs/utils/x.ts': "export const f = () => { throw new Error('a util may'); };\n",
  });
  expect(whys(check(r), 'effect-errors')).toEqual([
    'throw new Error("x") (a feature fails with a tagged error)',
    'Bad extends Error; an error is a Schema.TaggedError',
  ]);
});

test('role-shape: files are named by role, one class each with its tag, no free exported functions', () => {
  const r = tree({
    ...feature('backend', 'runs', 'Runs'),
    'apps/backend/src/features/runs/layer.ts': 'export {};\n',
    'apps/backend/src/features/runs/types.ts': 'export {};\n',
    'apps/backend/src/features/runs/helpers.ts': 'export {};\n',
    'apps/backend/src/features/runs/a.b.service.ts': klass('runs', 'RunsAService'),
    'apps/backend/src/features/runs/jobs.ts': `${klass('runs', 'Other')}export class Two extends Context.Service<Two, object>()('x', {}) {}\nexport function loose() { return 1; }\nexport const arrow = (a: number) => a;\n`,
  });
  expect(whys(check(r), 'role-shape').toSorted()).toEqual(
    [
      'no layer.ts: index.ts exports the merged layer',
      'types.ts is no role; name it <role>.ts or <qualifier>.<role>.ts, or put it in utils/',
      'helpers.ts is no role; name it <role>.ts or <qualifier>.<role>.ts, or put it in utils/',
      'a.b.service.ts has more than one qualifier',
      '2 classes (Other, Two); a role file holds one',
      'class Other is not named <Runs><Side?>Jobs',
      'class Two is not named <Runs><Side?>Jobs',
      "Two's tag is x, not agentlab/runs/Two",
      'Two has no static make',
      'exports the free function loose',
      'exports the free function arrow',
    ].toSorted(),
  );
});

test('role-shape: index exports the layer, utils do no I/O, a table and an error are declared once, errors.ts holds errors', () => {
  const r = tree({
    'apps/backend/src/features/runs/service.ts': klass('runs', 'RunsService'),
    'apps/backend/src/features/runs/index.ts': "export { RunsService } from './service.ts';\n",
    'apps/backend/src/features/runs/utils/disk.ts':
      "import { readFileSync } from 'node:fs';\nexport const f = () => readFileSync('x');\n",
    'apps/backend/src/features/runs/utils/pure.ts': 'export const f = (a: number) => a + 1;\n',
    'apps/backend/src/features/runs/schema.ts':
      "export const a = sqliteTable('things', {});\nexport function helper() {}\n",
    'apps/backend/src/features/runs/errors.ts':
      "export class Dup extends Schema.TaggedError<Dup>()('Dup', {}) {}\nexport const notAnError = 1;\n",
    'apps/backend/src/features/boards/service.ts': klass('boards', 'BoardsService'),
    'apps/backend/src/features/boards/index.ts': "export { BoardsLayer } from './service.ts';\n",
    'apps/backend/src/features/boards/schema.ts': "export const b = sqliteTable('things', {});\n",
    'apps/backend/src/features/boards/errors.ts': "export class Dup extends Schema.TaggedError<Dup>()('Dup', {}) {}\n",
    'apps/backend/src/features/boards/repository.ts': `${klass('boards', 'BoardsRepository', "import { Database } from '@/core/database.ts';\n")}const x = sqliteTable('loose', {});\n`,
    'apps/backend/src/core/utils/io.ts': "export const f = () => fetch('x');\n",
  });
  expect(whys(check(r), 'role-shape').toSorted()).toEqual(
    [
      'index.ts exports no RunsLayer (the merged layer)',
      'a utils file is pure, and this one does I/O (fs read, imports node:fs)',
      'a utils file is pure, and this one does I/O (fetch)',
      'schema.ts holds tables, and this has helper',
      'table things is also declared in apps/backend/src/features/boards/schema.ts',
      'errors.ts exports notAnError, which is no tagged error',
      'error Dup is also declared in apps/backend/src/features/boards/errors.ts',
      'declares a table outside a schema file',
    ].toSorted(),
  );
});

test('role-shape: a repository holds queries and a controller reaches only its service', () => {
  const r = tree({
    ...feature('backend', 'runs', 'Runs'),
    'apps/backend/src/features/runs/repository.ts': klass(
      'runs',
      'RunsRepository',
      "import { Database } from '@/core/database.ts';\nimport { RunsService } from './service.ts';\n",
    ),
    'apps/backend/src/features/runs/controller.ts': klass(
      'runs',
      'RunsController',
      "import { RunsRepository } from './repository.ts';\nimport { eq } from 'drizzle-orm';\n",
    ),
  });
  expect(whys(check(r), 'role-shape').toSorted()).toEqual([
    'its controller imports ./repository.ts; it goes through the service',
    'its controller imports drizzle-orm; it goes through the service',
    'its repository imports ./service.ts; it holds queries and transactions, no rules',
  ]);
});

test('the report groups by app and feature and ends with the rule totals', () => {
  const r = tree({ 'apps/hub/src/features/push/service.ts': 'export {};\n', 'apps/hub/src/main.ts': 'export {};\n' });
  expect(report(check(r))).toBe(
    [
      'apps/hub: 2',
      '  (app): 1',
      '    extra-app: apps/hub: the target apps are web, backend, agentctl, local; its features move into apps/backend',
      '  (src root): 1',
      '    loose-file: apps/hub/src/main.ts: src holds only features/, core/, entry/',
      '',
      'extra-app: 1',
      'loose-file: 1',
    ].join('\n'),
  );
});
