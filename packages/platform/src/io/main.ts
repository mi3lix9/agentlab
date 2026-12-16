// How a program runs as a process: on Bun, its failure reported and ending it with code 1, and a stop signal (SIGTERM,
// SIGINT) interrupting it so its finalizers run, then ending it with 0, as every service of agentlab always ended. The
// process ends with the program, whatever handle (a queue's connection) is still open.
import { runMain as bunRunMain } from '@effect/platform-bun/BunRuntime';
import { Cause, type Effect, Exit, Runtime } from 'effect';

export const runMain = <A, E>(program: Effect.Effect<A, E>): void => {
  bunRunMain(program, {
    teardown: (exit, onExit) => {
      const ended = (code: number): void => {
        onExit(code);
        process.exit(code);
      };
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) ended(0);
      else
        Runtime.defaultTeardown(exit, (code) => {
          ended(code);
        });
    },
  });
};
