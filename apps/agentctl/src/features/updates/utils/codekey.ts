// What the reloads share: the times a restarted unit has, what a unit or a program runs, and what a reload restarts.
import type { Effect } from 'effect';
import type { RunFailure } from './types.ts';

export const READY_S = 90; // a restarted unit has this long to come up healthy
export const STEADY_S = 3; // and must stay up this long, with no restart of its own
export const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// What a unit runs in a release: its entry file and the folders it reads at run time (its migrations, the web bundle).
export interface Runs {
  id: string;
  entry: string;
  reads: string[];
}

// One thing a job runs from the release, by the id code.json records it under, and the key of the files it runs.
export interface Part {
  id: string;
  key: string;
}

// A job that could not be restarted and was left as it is for a person to restart: the update goes on without it.
export interface Stuck {
  job: string;
  agent: string;
  container: string;
  why: string;
}

// What is restarted together: a service's container, or the programs of an agent's container.
export interface Job {
  id: string;
  stack: string;
  parts: Part[];
  containers: Effect.Effect<string[], RunFailure>; // its running containers
  runsRelease: Effect.Effect<boolean, RunFailure>; // false: its container still carries its own code (an agent not recreated yet)
  restart: (parts: Part[]) => Effect.Effect<string | Stuck, RunFailure>; // '' once they are up, else why not; Stuck: left
}
