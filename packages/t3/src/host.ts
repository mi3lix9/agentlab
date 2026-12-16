// What the host asks of an agent's T3 through its Accounts app (agentctl, the watcher): a project, a chat started in
// one on a model T3 has on, a notice that asks the agent to act. Each is an Effect with one evlog wide event, like the
// client's.
import { Effect } from 'effect';
import * as cli from './cli.ts';
import { failure, T3Refused, type T3Unreachable } from './errors.ts';
import { chatModel } from './models.ts';
import { op } from './op.ts';
import { manifest, settings } from './runtime.ts';
import { asScalarString as str } from '@agentlab/platform/utils/json';

// Makes `path` a T3 project (T3 takes it whether or not its server runs).
export function addProject(c: cli.Cli, title: string, path: string): Effect.Effect<void, T3Unreachable | T3Refused> {
  const args = ['project', 'add', '--title', title, path];
  return op('project-add', { project: path }, Effect.asVoid(cli.ran(c, 'add a project', args, 60_000)));
}

export interface HostStart {
  project: string;
  title: string;
  provider: string; // a provider instance T3 has on
  model: string;
  prompt: string;
}

// A chat started in the project on the named model: its thread ('' when T3 did not say).
export function startChat(c: cli.Cli, s: HostStart): Effect.Effect<string, T3Unreachable | T3Refused> {
  const label = 'start a chat';
  const args = cli.startArgs({
    project: s.project,
    title: s.title,
    model: ['--provider', s.provider, '--model', s.model],
  });
  return op(
    'start',
    { project: s.project },
    Effect.flatMap(
      Effect.tryPromise({ try: () => cli.thread(c, args, s.prompt, 120_000), catch: (e) => failure(label, e) }),
      (t) =>
        t.ok
          ? Effect.succeed(str(t.out['threadId']))
          : Effect.fail(failure(label, cli.threadFailure(t, 'T3 did not start it'))),
    ),
  );
}

export interface ProjectChat {
  project: string; // a folder, made a T3 project first (already one is fine)
  projectTitle: string;
  title: string;
  prompt: string;
}

// A chat in a project on chatModel's pick (T3's userdata folder `userdata`): its thread; refused when T3 has no model
// to run it on.
export function startInProject(
  c: cli.Cli,
  userdata: string,
  s: ProjectChat,
): Effect.Effect<string, T3Unreachable | T3Refused> {
  return Effect.gen(function* startInProject() {
    yield* Effect.ignore(addProject(c, s.projectTitle, s.project));
    const model = chatModel(settings(userdata), manifest(userdata));
    if (!model)
      return yield* Effect.fail(
        T3Refused.of('T3 has no enabled provider with a known model (turn one on in T3 Code settings → Providers)'),
      );
    const [provider, name] = model;
    return yield* startChat(c, { project: s.project, title: s.title, provider, model: name, prompt: s.prompt });
  });
}

export interface NoticeAsk {
  text: string;
  title: string; // of the chat it starts when no chat is open
  chat: string; // the chat an earlier notice started ('' none)
}

export interface NoticeSent {
  chat: string; // where it went ('' when T3 did not say which chat it started)
  own: boolean; // a chat the notice started: the caller keeps it, so the next notice of its kind goes there too
}

// What a notice reads of the agent's T3 chats: the owner's newest open one ('' none) and whether a chat is still open.
export interface NoticeChats {
  newest: Effect.Effect<string, T3Unreachable>;
  open(chat: string): Effect.Effect<boolean, T3Unreachable>;
}

// A short notice that asks the agent to act: into the chat an earlier notice of its kind started while that is open,
// else the owner's newest open chat, else a chat of its own in `project` (never a settled or archived chat).
export function notice(
  c: cli.Cli,
  where: { userdata: string; project: string; chats: NoticeChats },
  ask: NoticeAsk,
): Effect.Effect<NoticeSent, T3Unreachable | T3Refused> {
  const label = 'send a notice';
  const send = (chat: string) =>
    op(
      'notice',
      { chat },
      Effect.flatMap(
        Effect.tryPromise({
          try: () => cli.thread(c, cli.sendArgs(chat), ask.text),
          catch: (e) => failure(label, e),
        }),
        (t) => (t.ok ? Effect.void : Effect.fail(failure(label, cli.threadFailure(t, 'T3 did not take it')))),
      ),
    );
  return Effect.gen(function* telling() {
    const kept = ask.chat && (yield* where.chats.open(ask.chat)) ? ask.chat : '';
    const chat = kept || (yield* where.chats.newest);
    if (chat) {
      yield* send(chat);
      return { chat, own: kept !== '' };
    }
    const started = yield* startInProject(c, where.userdata, {
      project: where.project,
      projectTitle: 'Workspace',
      title: ask.title,
      prompt: ask.text,
    });
    return { chat: started, own: started !== '' };
  });
}
