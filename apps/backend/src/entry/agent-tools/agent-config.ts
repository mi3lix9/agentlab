import { Effect } from 'effect';
import { AgentSettingsConfigService } from '@/features/agent-settings/index.ts';
import { names } from '@/features/companions/index.ts';

const code = await Effect.runPromise(
  Effect.flatMap(Effect.service(AgentSettingsConfigService), (config) => config.run(process.argv.slice(2), names)).pipe(
    Effect.provide(AgentSettingsConfigService.layer),
  ),
);
process.exit(code);
