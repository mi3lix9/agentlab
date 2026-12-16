// The network feature's services over a fake host: the real ones with the parts a test names replaced (the rest answers
// as the host does; Cloudflare itself is whatever the test makes fetch answer).
import { Effect } from 'effect';
import { Failed, type UtilApi } from '#agentctl/src/core/util.ts';
import {
  ApiError,
  NetworkAccessService,
  NetworkApiService,
  NetworkChecksService,
  NetworkClientService,
  NetworkGateService,
  NetworkGatewayService,
  NetworkHostsService,
  NetworkHttpsService,
  NetworkPermissionsService,
  NetworkProbeService,
  NetworkSetupService,
  NetworkTunnelService,
  type NetworkApi,
  type NetworkClient,
  type NetworkPermissions,
  type NetworkProbe,
} from '#agentctl/src/features/network/index.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface NetworkParts {
  util?: Partial<UtilApi>;
  api?: Partial<NetworkApi>;
  probe?: Partial<NetworkProbe>;
  client?: Partial<NetworkClient>;
  permissions?: Partial<NetworkPermissions>;
}

export function networkWith(parts: NetworkParts = {}) {
  const util = utilWith(parts.util);
  const api: NetworkApi = { ...NetworkApiService.make(util), ...parts.api };
  const gate = NetworkGateService.make(util);
  const probe: NetworkProbe = { ...NetworkProbeService.make(util), ...parts.probe };
  const https = NetworkHttpsService.make(util, api, gate, probe);
  const access = NetworkAccessService.make(api, gate, https);
  const tunnels = NetworkTunnelService.make(util, api);
  const gateway = NetworkGatewayService.make(util, api);
  const client: NetworkClient = { ...NetworkClientService.make(util, api), ...parts.client };
  const permissions: NetworkPermissions = { ...NetworkPermissionsService.make(api), ...parts.permissions };
  const checks = NetworkChecksService.make(api, client, gate, probe);
  const setup = NetworkSetupService.make(util, api, tunnels, access, https, gate, gateway, client, permissions, probe);
  const hosts = NetworkHostsService.make(util);
  return { util, api, gate, probe, https, access, tunnels, gateway, client, permissions, checks, setup, hosts };
}

export type Network = ReturnType<typeof networkWith>;

// An Effect of the services run to a promise: a refused call is a Failed, as the command shows it.
export function run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(
    Effect.mapError(effect, (error) => (error instanceof ApiError ? new Failed(error.message) : error)),
  );
}
