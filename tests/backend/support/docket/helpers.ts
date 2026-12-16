// A Docket service in memory for tests: its database, a clock that moves only when told, a cluster of three people
// (sara and omar own agents, ada is an admin), and a queue that records what would be queued.
import { expect } from 'bun:test';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { logger } from '@agentlab/platform/log';
import { buildApp, type Docket, type Edge } from '#backend/src/entry/docket.ts';
import type { FastifyInstance } from 'fastify';
import { ctxOf, type Ctx } from './ctx.ts';
import { createBoard, setMember } from './legacy/boards.ts';
import { AgentLinkController, type LinkOptions } from '#backend/src/features/agent-link/index.ts';
import {
  DEFAULT_PIPELINE,
  LINEAR_OFF,
  type AgentWho,
  type PersonWho,
  type PipelineSettings,
} from '#backend/src/features/boards/index.ts';
import type { Db } from '#backend/src/core/database.ts';
import { Context, Effect, type Layer } from 'effect';
import { openDb } from './database.ts';
import { clusterOf, RecordedJobs, servicesFor } from './memory.ts';

export const SARA = 'sara@example.com';
export const OMAR = 'omar@example.com';
export const ADA = 'ada@example.com';

export interface World {
  ctx: Ctx;
  services: Context.Context<Docket>;
  // runs an Effect over the services this world holds
  run: <A, E>(work: Effect.Effect<A, E, Docket>) => Promise<A>;
  // the service's HTTP app over these services
  app: (...args: Parameters<typeof buildApp>) => FastifyInstance;
  jobs: RecordedJobs;
  clock: { now: number };
  tick: (ms?: number) => number;
  cluster: { value: ClusterJson };
}

// `edge`: where it keeps files and Linear keys and the Linear it reaches (none: a world without them); `link`: how its
// links to the agents dial.
export function world(cluster: ClusterJson = clusterOf(), edge?: Layer.Layer<Edge>, link?: LinkOptions): World {
  const clock = { now: 1_780_000_000_000 };
  const jobs = new RecordedJobs();
  const holder = { value: cluster };
  const base = {
    db: openDb(''),
    now: () => clock.now,
    cluster: () => holder.value,
    log: logger('docket-test'),
  };
  const services = servicesFor(base, jobs, edge, link);
  return {
    ctx: ctxOf(base, services),
    services,
    run: (work) => Effect.runPromise(Effect.provideContext(work, services)),
    app: (...args) => Effect.runSync(Effect.provideContext(buildApp(...args), services)),
    jobs,
    clock,
    cluster: holder,
    tick: (ms = 1000) => (clock.now += ms),
  };
}

// Asserts that `work` fails with a message containing `said` (bun's async matchers are typed as if synchronous).
export async function refused(work: Promise<unknown>, said: string): Promise<void> {
  const error: unknown = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof Error ? error.message : '').toContain(said);
}

// What the service serves `agent` over its link, on this world.
export function linkHandlers(w: World, agent: string) {
  return Context.get(w.services, AgentLinkController).handlers(agent);
}

export function person(email: string, admin = false): PersonWho {
  return { kind: 'person', email, admin };
}

export function agentWho(agent: string, owner: string, companion?: string): AgentWho {
  return companion ? { kind: 'agent', agent, owner, companion } : { kind: 'agent', agent, owner };
}

// A team board sara owns, in the columns boards had before its pipeline got a table (a test of an older migration).
export function oldBoard(
  db: Db,
  b: { id: string; key: string; created?: number; archived?: boolean; pipeline?: PipelineSettings },
): void {
  db.$client.run(
    `insert into boards (id, kind, key, name, owner, pipeline, linear, archived, created)
     values (?, 'team', ?, 'B', ?, ?, ?, ?, ?)`,
    [
      b.id,
      b.key,
      SARA,
      JSON.stringify(b.pipeline ?? DEFAULT_PIPELINE),
      JSON.stringify({ ...LINEAR_OFF, cursor: '' }),
      b.archived ? 1 : 0,
      b.created ?? 1,
    ],
  );
}

// A team board ENG that sara owns and omar is a member of.
export async function teamBoard(w: World, key = 'ENG') {
  const board = createBoard(w.ctx, person(SARA), 'team', key, 'Engineering');
  await setMember(w.ctx, person(SARA), board.id, OMAR, 'member');
  w.tick();
  return board;
}
