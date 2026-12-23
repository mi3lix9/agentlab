// What the service takes of the agent's T3. host.service.ts makes the real one; tests give fakes.
import type { Effect } from 'effect';
import type { Outcome } from './outcome.ts';

export interface RepoProject {
  repo: string; // owner/name
  project: string; // its folder
}

export interface KitChats {
  readonly ready: Effect.Effect<string>; // '' : a chat can start, else why not
  // a new chat on the standard tier; one already made under `key` since `since` is found instead
  readonly start: (chat: {
    project: string;
    title: string;
    prompt: string;
    key: string;
    since: number;
  }) => Effect.Effect<string, unknown>;
  readonly outcome: (thread: string) => Effect.Effect<Outcome, unknown>;
  readonly nudge: (thread: string, text: string) => Effect.Effect<void, unknown>;
  readonly stop: (thread: string) => Effect.Effect<void, unknown>;
  readonly link: (thread: string) => string;
}

export interface QaKitHost {
  readonly projects: Effect.Effect<RepoProject[]>; // the T3 projects with a GitHub repository, one for each
  readonly chats: KitChats;
  readonly now: () => number; // epoch ms
  readonly warn: (message: string, error: unknown) => void;
}
