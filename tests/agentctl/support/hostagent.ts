// The host agent's services over a fake host. `stoppedHost` answers as a host where the host agent is stopped, with no T3
// projects and a code index that is not installed: a case takes one, changes what it reads and hands it to
// `hostAgentWith` (the services keep that object, so a change after it is seen too). Its `paths` are where the files the
// host agent is made of go: a case points them into its own folder, never /etc or /var.
import { Effect } from 'effect';
import { Verified } from '#agentctl/src/core/verified.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { HostAgentAccountsService } from '#agentctl/src/features/host-agent/accounts.service.ts';
import { HostAgentChecksService } from '#agentctl/src/features/host-agent/checks.service.ts';
import { HostAgentCodeIndexService } from '#agentctl/src/features/host-agent/codeindex.service.ts';
import { HostAgentEnsureService } from '#agentctl/src/features/host-agent/ensure.service.ts';
import { HostAgentEnvironmentService } from '#agentctl/src/features/host-agent/environment.service.ts';
import { HostAgentFilesService } from '#agentctl/src/features/host-agent/files.service.ts';
import { HostAgentProbeService, type HostAgentHost } from '#agentctl/src/features/host-agent/probe.service.ts';
import { HostAgentSettingsService } from '#agentctl/src/features/host-agent/settings.service.ts';
import { HostAgentStateService } from '#agentctl/src/features/host-agent/state.service.ts';
import type { HostPaths } from '#agentctl/src/features/host-agent/utils/hostagent.ts';
import { StacksBuilderService, StacksPinsService, StacksRenderService } from '#agentctl/src/features/stacks/index.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export type FakeHost = { -readonly [K in keyof HostAgentHost]: HostAgentHost[K] };

// `paths` is read when asked, so a case may point it elsewhere later
export const stoppedHost = (paths: HostPaths): FakeHost => ({
  paths: Effect.sync(() => paths),
  active: Effect.succeed(false),
  cgroup: Effect.succeed(''),
  insideUnit: Effect.succeed(false),
  accountsStale: () => Effect.succeed(false),
  projects: () => Effect.succeed([]),
  answers: () => Effect.succeed(true),
  installCodeIndex: () => Effect.succeed(''),
  codeIndexVersion: () => Effect.succeed(null),
  codeIndexCacheRefused: () => Effect.succeed(''),
  dockerMounts: Effect.succeed([]),
  addProject: () => Effect.void,
});

export function hostAgentWith(host: HostAgentHost, util: Partial<UtilApi> = {}) {
  const api = utilWith(util);
  const pins = StacksPinsService.make(api);
  const accounts = HostAgentAccountsService.make(api);
  const probe = HostAgentProbeService.make(api, accounts, pins, host);
  const environment = HostAgentEnvironmentService.make(probe, StacksBuilderService.make(api));
  const render = StacksRenderService.make(api, pins);
  const state = HostAgentStateService.make(api, probe, render);
  const files = HostAgentFilesService.make(api, probe);
  const settings = HostAgentSettingsService.make(api, probe, files);
  const codeIndex = HostAgentCodeIndexService.make(api, probe, environment, pins);
  const checks = HostAgentChecksService.make(api, probe, state);
  const ensure = HostAgentEnsureService.make(
    api,
    Verified.make(api),
    probe,
    files,
    settings,
    codeIndex,
    state,
    environment,
    pins,
  );
  return { util: api, pins, accounts, probe, environment, render, state, files, settings, codeIndex, checks, ensure };
}
