// The host agent: T3 Code with Claude Code and Codex as root on the host, for admins. The services (apply's step, the
// setup and pairing commands, the doctor's checks) do its work; what it is made of is in utils/hostagent.ts.
import { Layer } from 'effect';
import { HostAgentAccountsService } from './accounts.service.ts';
import { HostAgentChecksService } from './checks.service.ts';
import { HostAgentCodeIndexService } from './codeindex.service.ts';
import { HostAgentEnsureService } from './ensure.service.ts';
import { HostAgentEnvironmentService } from './environment.service.ts';
import { HostAgentFilesService } from './files.service.ts';
import { HostAgentProbeService, type HostAgentHost } from './probe.service.ts';
import { HostAgentSettingsService } from './settings.service.ts';
import { HostAgentStateService } from './state.service.ts';

export * as hostagent from './utils/hostagent.ts';
export { HostAgentCallError } from './errors.ts';
export {
  HostAgentAccountsService,
  HostAgentChecksService,
  HostAgentCodeIndexService,
  HostAgentEnsureService,
  HostAgentEnvironmentService,
  HostAgentFilesService,
  HostAgentProbeService,
  HostAgentSettingsService,
  HostAgentStateService,
  type HostAgentHost,
};
export type { HostAgentAccounts } from './accounts.service.ts';
export type { HostAgentChecks } from './checks.service.ts';
export type { HostAgentCodeIndex } from './codeindex.service.ts';
export type { HostAgentEnsure } from './ensure.service.ts';
export type { HostAgentEnvironment } from './environment.service.ts';
export type { HostAgentFiles } from './files.service.ts';
export type { HostAgentProbe } from './probe.service.ts';
export type { HostAgentSettings } from './settings.service.ts';
export type { HostAgentState } from './state.service.ts';
export { folder } from './utils/hostagent.ts';

// the services of the feature (left to provide: Util, Verified, the stacks' pins, builder and render)
const probe = HostAgentProbeService.layer.pipe(Layer.provideMerge(HostAgentAccountsService.layer));
const base = Layer.mergeAll(
  HostAgentEnvironmentService.layer,
  HostAgentStateService.layer,
  HostAgentFilesService.layer,
).pipe(Layer.provideMerge(probe));
const tools = Layer.mergeAll(
  HostAgentSettingsService.layer,
  HostAgentCodeIndexService.layer,
  HostAgentChecksService.layer,
).pipe(Layer.provideMerge(base));
export const HostAgentLayer = HostAgentEnsureService.layer.pipe(Layer.provideMerge(tools));
