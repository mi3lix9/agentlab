import { Effect } from 'effect';
import { Command, CompanionsRecordsClient, defaults } from '@/features/companions/index.ts';
import { ChannelsCli } from '@/features/channels/index.ts';

const deps = defaults(CompanionsRecordsClient.make());

process.exit(
  await Effect.runPromise(
    Effect.flatMap(ChannelsCli.make, (cli) =>
      cli.run(deps, new Command(deps), process.argv.slice(2), (t) => process.stderr.write(t)),
    ),
  ),
);
