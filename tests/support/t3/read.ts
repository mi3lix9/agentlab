// T3's database read now: the reader's value, or its failure thrown.
import { readT3, type T3 } from '@agentlab/t3/db';
import { Effect } from 'effect';

export const readSync = <A, E>(path: string, read: (db: T3) => Effect.Effect<A, E>): A =>
  Effect.runSync(readT3(path, read));
