// How people reach the agents through Cloudflare (the tunnel, DNS or hostname routes, Access, Gateway, private HTTPS), the
// hosts file, and the machine's short name (command.ts: main.ts imports it by path, apply imports this index).
import { Layer } from 'effect';
import { NetworkAccessService } from './access.service.ts';
import { NetworkApiService } from './api.service.ts';
import { NetworkChecksService } from './checks.service.ts';
import { NetworkClientService } from './client.service.ts';
import { NetworkGateService } from './gate.service.ts';
import { NetworkGatewayService } from './gateway.service.ts';
import { NetworkHostsService } from './hosts.service.ts';
import { NetworkHttpsService } from './https.service.ts';
import { NetworkPermissionsService } from './permissions.service.ts';
import { NetworkProbeService } from './probe.service.ts';
import { NetworkSetupService } from './setup.service.ts';
import { NetworkTunnelService } from './tunnel.service.ts';

// every service of the feature, each wired to those it needs (left to provide: Util)
const leaves = Layer.mergeAll(
  NetworkApiService.layer,
  NetworkGateService.layer,
  NetworkProbeService.layer,
  NetworkHostsService.layer,
);
const withHttps = NetworkHttpsService.layer.pipe(Layer.provideMerge(leaves));
const withAccess = NetworkAccessService.layer.pipe(Layer.provideMerge(withHttps));
const withParts = Layer.mergeAll(
  NetworkTunnelService.layer,
  NetworkGatewayService.layer,
  NetworkClientService.layer,
  NetworkPermissionsService.layer,
).pipe(Layer.provideMerge(withAccess));
const withChecks = NetworkChecksService.layer.pipe(Layer.provideMerge(withParts));
export const NetworkLayer = NetworkSetupService.layer.pipe(Layer.provideMerge(withChecks));

export { NetworkAccessService, type NetworkAccess, type People } from './access.service.ts';
export { NetworkApiService, type NetworkApi } from './api.service.ts';
export { NetworkChecksService, type NetworkChecks } from './checks.service.ts';
export { NetworkClientService, type NetworkClient } from './client.service.ts';
export { ApiError, HttpsNotReady } from './errors.ts';
export { NetworkGateService, type NetworkGate } from './gate.service.ts';
export { NetworkGatewayService, type NetworkGateway } from './gateway.service.ts';
export { NetworkHostsService, type NetworkHosts } from './hosts.service.ts';
export { NetworkHttpsService, type NetworkHttps } from './https.service.ts';
export { HTTPS, httpsState, type HttpsFacts, type HttpsState } from './machine.ts';
export { NetworkPermissionsService, type NetworkPermissions } from './permissions.service.ts';
export { NetworkProbeService, type NetworkProbe } from './probe.service.ts';
export { NetworkSetupService, type NetworkSetup } from './setup.service.ts';
export { NetworkTunnelService, type NetworkTunnel } from './tunnel.service.ts';
export type { Cloud, CloudflareApi } from './utils/cloud.ts';
export * as hostsfile from './utils/hostsfile.ts';
export { privateHosts } from './utils/names.ts';
export * as cloudflare from './utils/permissions.ts';
export { neededPermissions, PERMISSIONS, refused } from './utils/permissions.ts';
export { loginMethods, REAUTH } from './utils/reauth.ts';
export type { Fact, Fetch, Method, PermissionKey } from './utils/types.ts';
export { API } from './utils/types.ts';
