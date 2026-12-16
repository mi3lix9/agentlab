import { Effect } from 'effect';
import { CompanionsCli, CompanionsRecordsClient, defaults } from '@/features/companions/index.ts';

process.exit(
  await Effect.runPromise(
    Effect.flatMap(CompanionsCli.make, (cli) =>
      cli.run(defaults(CompanionsRecordsClient.make()), process.argv.slice(2), (t) => process.stderr.write(t)),
    ),
  ),
);
