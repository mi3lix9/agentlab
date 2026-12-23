// The agent's T3 as the service takes it: its projects and the chats.
import { githubName } from '@agentlab/core/docket-repo';
import { environmentId } from '@agentlab/t3';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { pathExists } from '@/core/files.ts';
import { projects } from '@/features/code-index/index.ts';
import type { KitChats, QaKitHost, RepoProject } from './utils/deps.ts';
import { outcomeOf } from './utils/outcome.ts';

const NO_MODEL = 'T3 has no model to run it on: turn a provider on in T3 Code’s settings.';

export class QaKitsHostService extends Context.Service<QaKitsHostService, QaKitHost>()(
  'agentlab/qa-kits/QaKitsHostService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const client = () => ctx.t3.client(); // per call: a test that moves T3 is followed

      const chats: KitChats = {
        ready: Effect.suspend(() => client().tiers).pipe(Effect.map((tiers) => (tiers ? '' : NO_MODEL))),
        start: ({ project, title, prompt, key, since }) =>
          Effect.suspend(() =>
            client().start({
              project,
              title,
              prompt,
              model: { kind: 'tier', tier: 'standard' },
              key: { key, since },
            }),
          ),
        outcome: (thread) =>
          Effect.gen(function* outcome() {
            const turn = yield* client().turn(thread);
            const restarted = yield* client().restarted;
            return outcomeOf(turn.state, ctx.t3.endedBy(turn, restarted, ctx.now()));
          }),
        nudge: (thread, text) => Effect.suspend(() => client().nudge(thread, text)),
        stop: (thread) => Effect.suspend(() => client().stop(thread)),
        link: (thread) => {
          const env = environmentId(ctx.t3.userdata());
          return env ? `t3code://threads/${encodeURIComponent(env)}/${encodeURIComponent(thread)}` : '';
        },
      };

      const origin = (folder: string) =>
        Effect.promise(() =>
          ctx.sh.exec(['git', '-C', folder, 'remote', 'get-url', 'origin'], { timeoutMs: 30_000 }),
        ).pipe(Effect.map((r) => (r.code === 0 ? githubName(r.stdout) : '')));

      // one project for each repository: its folder with the shortest path, so a checkout before one inside it
      const repoProjects = Effect.gen(function* repoProjects() {
        if (!pathExists(ctx.paths.t3Db)) return [];
        const folders = projects(ctx)
          .map((p) => p.repo)
          .toSorted((a, b) => a.length - b.length || a.localeCompare(b));
        const names = yield* Effect.forEach(folders, origin, { concurrency: 4 });
        const found = new Map<string, RepoProject>();
        for (const [i, project] of folders.entries()) {
          const repo = names[i] ?? '';
          if (repo && !found.has(repo.toLowerCase())) found.set(repo.toLowerCase(), { repo, project });
        }
        return [...found.values()].toSorted((a, b) => a.repo.localeCompare(b.repo));
      });

      return {
        projects: repoProjects,
        chats,
        now: () => ctx.now(),
        warn: (message: string, error: unknown) => {
          ctx.log.warn(message, error);
        },
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
