// What the first start of the TypeScript tools records: the steps it ran, in a file under the agent's home.
import { join } from 'node:path';
import type { Effect } from 'effect';
import { z } from 'zod';

export interface Step<E = never> {
  id: string;
  run: (home: string) => Effect.Effect<void, E>;
}

export const Done = z.object({ done: z.array(z.string()) });

export function migrationsFile(home: string): string {
  return join(home, '.local', 'state', 'agent', 'tools', '.migrations.json');
}
