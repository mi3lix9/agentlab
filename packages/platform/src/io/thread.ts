// A worker thread running the module at `href`.
import { Effect } from 'effect';

export const startThread = (href: string): Worker => Effect.runSync(Effect.sync(() => new Worker(new URL(href))));
