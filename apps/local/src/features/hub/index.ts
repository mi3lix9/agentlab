// The hub feature: what this computer says to the hub's relay.
import { HubService } from './service.ts';

// The hub service; it needs nothing but the network.
export const HubLayer = HubService.layer;

export { HubRefused, HubUnreadable } from './errors.ts';
export { HubService } from './service.ts';
export { connectorAddress, relayOrigin } from './utils/relay.ts';
