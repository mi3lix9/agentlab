// What T3 says of the chats a usage limit stopped.
import { z } from 'zod';

// One chat a usage limit stopped, as T3's `limited` read lists it (epoch ms).
export interface Stopped {
  thread: string;
  title: string;
  run: string;
  stopped: number;
  resets_at: number | null;
}

const Limited = z.array(
  z.object({
    thread: z.string(),
    title: z.string().catch(''),
    run: z.string(),
    stopped: z.number(),
    resets_at: z.number().nullable().catch(null),
  }),
);

// The stopped chats in what T3 said; undefined when it said nothing readable.
export function stoppedIn(said: unknown): Stopped[] | undefined {
  const parsed = Limited.safeParse(said);
  return parsed.success ? parsed.data : undefined;
}

// {run: why its chat is settled} in what T3 said; undefined when it said nothing readable.
export function settledIn(said: unknown): Record<string, string> | undefined {
  const parsed = z.record(z.string(), z.string()).safeParse(said);
  return parsed.success ? parsed.data : undefined;
}
