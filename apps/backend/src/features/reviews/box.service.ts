// A review's outbox folder in the agent's files: what the review chat leaves there (its threads, its QA report and
// screenshots) and the token the lead's chat reads, which goes once the review is published.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import type { Thread } from './utils/pulls.ts';

// What the review code calls, as plain functions: it is not on Effect yet.
export interface BoxPlain {
  make(dir: string): void;
  threads(box: string): Thread[];
  dropToken(box: string): void;
  report(path: string): string | null;
  names(box: string): string[];
  base64(path: string): string;
}

export class ReviewsBoxService extends Context.Service<
  ReviewsBoxService,
  {
    // the folder, made with its parents
    readonly make: (dir: string) => Effect.Effect<void>;
    // the threads the review was started with (threads.json); none when it is missing or broken
    readonly threads: (box: string) => Effect.Effect<Thread[]>;
    // the lead's chat is done with its token
    readonly dropToken: (box: string) => Effect.Effect<void>;
    // a report file's text, or null when it is missing
    readonly report: (path: string) => Effect.Effect<string | null>;
    // the names of the files in the folder
    readonly names: (box: string) => Effect.Effect<string[]>;
    readonly base64: (path: string) => Effect.Effect<string>;
    readonly plain: BoxPlain;
  }
>()('agentlab/reviews/ReviewsBoxService', {
  make: Effect.sync(() => {
    const plain: BoxPlain = {
      make: (dir) => {
        mkdirSync(dir, { recursive: true });
      },
      threads: (box) => {
        try {
          const v = JSON.parse(readFileSync(join(box, 'threads.json'), 'utf8')) as unknown;
          return Array.isArray(v) ? (v as Thread[]) : [];
        } catch {
          return [];
        }
      },
      dropToken: (box) => {
        rmSync(join(box, '.token'), { force: true });
      },
      report: (path) => {
        if (!existsSync(path)) return null;
        const real = realpathSync(path);
        return statSync(real).isFile() ? readFileSync(real, 'utf8') : null;
      },
      names: (box) => readdirSync(box),
      base64: (path) => readFileSync(path).toString('base64'),
    };
    return {
      make: (dir) =>
        Effect.sync(() => {
          plain.make(dir);
        }),
      threads: (box) => Effect.sync(() => plain.threads(box)),
      dropToken: (box) =>
        Effect.sync(() => {
          plain.dropToken(box);
        }),
      report: (path) => Effect.sync(() => plain.report(path)),
      names: (box) => Effect.sync(() => plain.names(box)),
      base64: (path) => Effect.sync(() => plain.base64(path)),
      plain,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
