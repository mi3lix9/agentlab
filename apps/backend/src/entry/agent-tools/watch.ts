import { Effect } from 'effect';
import { WatchesCli } from '@/features/watches/index.ts';

const argv = process.argv.slice(2);
const cli = Effect.flatMap(Effect.service(WatchesCli), (c) =>
  c.run(
    argv,
    (t) => process.stdout.write(t),
    (t) => process.stderr.write(t),
  ),
).pipe(Effect.provide(WatchesCli.layer));

process.exit(await Effect.runPromise(cli));
