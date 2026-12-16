import { Effect } from 'effect';
import { ReviewGuardLayer, ReviewGuardService } from '@/features/review-guard/index.ts';

// Exit 2 blocks the tool call and sends stderr back to the model; any other exit lets it through.
const input = await Bun.stdin.text();
const why = await Effect.runPromise(
  Effect.flatMap(Effect.service(ReviewGuardService), (guard) =>
    guard.verdict(input, process.env['T3CODE_THREAD_ID'] ?? ''),
  ).pipe(Effect.provide(ReviewGuardLayer)),
);
if (why) {
  process.stderr.write(`${why}\n`);
  process.exit(2);
}
