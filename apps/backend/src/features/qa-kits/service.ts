// The QA kits: what each repository has, the one chat at a time that makes one, and what became of it. Each run is
// recorded, so after a restart its chat is read again.
import { Context, Effect, Layer, Semaphore } from 'effect';
import type { QaKit, QaKits } from '@agentlab/core/qa-kits';
import { kitPrompt } from '@agentlab/platform/review/kit-prompt';
import { errorText } from '@agentlab/platform/utils/text';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { QaKitsFoldersService } from './folders.service.ts';
import { QaKitsHostService } from './host.service.ts';
import { QaKitsRepository, type QaKitRun } from './repository.ts';
import type { QaKitHost, RepoProject } from './utils/deps.ts';
import type { Outcome } from './utils/outcome.ts';

const NEVER_RAN_MS = 10 * MINUTE_MS;
const CARRY_ON = 'The server restarted while you worked. Carry on making the QA kit.';
const NOT_SWITCHED = 'The new kit is ready but not switched: reviews were still using the old one.';

const ENDINGS: Partial<Record<Outcome, string>> = {
  none: 'Its chat never ran.',
  stopped: 'Its chat was stopped in T3.',
  failed: 'Its chat ended with an error.',
  finished: 'Its chat ended without a new kit.',
};

type Folders = Context.Service.Shape<typeof QaKitsFoldersService>;
type Runs = Context.Service.Shape<typeof QaKitsRepository>;

export class QaKitsService extends Context.Service<
  QaKitsService,
  {
    readonly list: Effect.Effect<QaKits>;
    // '' when a chat is on its way (or already was for this repository), else why not
    readonly make: (repo: string) => Effect.Effect<string>;
    readonly stop: (repo: string) => Effect.Effect<string>;
    // each chat still recorded as making is read, and its run closed when it is over
    readonly follow: Effect.Effect<void>;
  }
>()('agentlab/qa-kits/QaKitsService') {
  static make(runs: Runs, folders: Folders, host: QaKitHost): Context.Service.Shape<typeof QaKitsService> {
    const { chats } = host;
    const starting = new Set<string>(); // the repositories whose chat this process is starting
    const one = Semaphore.makeUnsafe(1); // two asks never start two chats

    const view = ({ repo }: RepoProject) =>
      Effect.gen(function* view() {
        const kit = folders.read(folders.dir(repo));
        const run = yield* runs.get(repo);
        // a chat its owner carried on after it had failed may have made the kit since
        const late = run?.state === 'failed' && folders.madeSince(folders.dir(repo), run.startedMs);
        const shown: QaKit = {
          repo,
          reviews: folders.oldReviews(repo),
          kit: kit
            ? {
                made: kit.manifest?.made ?? kit.modifiedMs,
                reviews: kit.manifest?.reviews ?? null,
                upSeconds: kit.manifest?.upSeconds ?? null,
                tools: kit.manifest?.tools ?? [],
              }
            : null,
          run: run
            ? {
                state: late ? 'ended' : run.state,
                since: run.startedMs,
                why: late ? '' : run.why,
                chat: run.thread ? chats.link(run.thread) : '',
              }
            : null,
        };
        return shown;
      });

    const launch = ({ repo, project, startedMs }: QaKitRun) =>
      Effect.gen(function* launch() {
        const thread = yield* chats.start({
          project,
          title: `QA kit: ${repo}`,
          prompt: kitPrompt({
            repo,
            project,
            kit: folders.dir(repo),
            workspace: folders.workspace,
            reviews: folders.oldReviews(repo),
          }),
          key: `qa-kit-${repo}-${startedMs}`,
          since: startedMs,
        });
        yield* runs.update(repo, startedMs, { thread });
        if ((yield* runs.get(repo))?.state !== 'making') yield* chats.stop(thread); // stopped while it was starting
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* notStarted() {
            host.warn(`QA kit of ${repo}: its chat did not start`, error);
            yield* runs.update(repo, startedMs, {
              state: 'failed',
              why: `Its chat did not start: ${errorText(error)}`,
            });
          }),
        ),
        Effect.ensuring(Effect.sync(() => void starting.delete(repo))),
      );

    const make = (asked: string) =>
      Effect.gen(function* make() {
        const found = (yield* host.projects).find((p) => p.repo.toLowerCase() === asked.toLowerCase());
        if (!found) return 'No project of this agent has that repository.';
        const [busy] = yield* runs.making();
        if (busy) return busy.repo === found.repo ? '' : `The kit of ${busy.repo} is being made: one at a time.`;
        const unready = yield* chats.ready;
        if (unready) return unready;
        const run: QaKitRun = { ...found, thread: '', state: 'making', why: '', startedMs: host.now() };
        yield* runs.put(run);
        starting.add(run.repo);
        yield* Effect.forkDetach(launch(run)); // the row says it is being made at once; a chat takes a while to start
        return '';
      }).pipe(one.withPermits(1));

    const stop = (repo: string) =>
      Effect.gen(function* stop() {
        const run = (yield* runs.making()).find((r) => r.repo.toLowerCase() === repo.toLowerCase());
        if (!run) return '';
        if (run.thread) {
          const why = yield* chats.stop(run.thread).pipe(
            Effect.as(''),
            Effect.catch((error) => Effect.succeed(`T3 did not stop its chat: ${errorText(error)}`)),
          );
          if (why) return why;
        }
        yield* runs.update(run.repo, run.startedMs, { state: 'ended' });
        return '';
      });

    const judge = (run: QaKitRun) =>
      Effect.gen(function* judge() {
        if (!run.thread) {
          if (starting.has(run.repo)) return;
          starting.add(run.repo);
          yield* launch(run); // a restart came between the record and the chat
          return;
        }
        const outcome = yield* chats.outcome(run.thread);
        if (outcome === 'going') return;
        const dir = folders.dir(run.repo);
        if (folders.madeSince(dir, run.startedMs))
          return yield* runs.update(run.repo, run.startedMs, { state: 'ended' });
        if (outcome === 'cut') return yield* chats.nudge(run.thread, CARRY_ON);
        if (outcome === 'none' && host.now() - run.startedMs < NEVER_RAN_MS) return;
        const why = folders.madeSince(`${dir}.next`, run.startedMs) ? NOT_SWITCHED : (ENDINGS[outcome] ?? '');
        yield* runs.update(run.repo, run.startedMs, { state: 'failed', why });
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            host.warn(`QA kit of ${run.repo}: reading its chat failed`, error);
          }),
        ),
      );

    return {
      list: Effect.gen(function* list() {
        const repos = yield* Effect.forEach(yield* host.projects, view);
        return { repos };
      }),
      make,
      stop,
      follow: Effect.gen(function* follow() {
        yield* Effect.forEach(yield* runs.making(), judge, { discard: true });
      }),
    };
  }

  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* layer() {
      return QaKitsService.make(yield* QaKitsRepository, yield* QaKitsFoldersService, yield* QaKitsHostService);
    }),
  );
}
