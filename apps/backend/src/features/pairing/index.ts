// The pairing feature: signing in to an agent's T3 and pairing devices to it. The agent's Accounts app makes pairing
// links, lists and revokes the paired devices and signs a browser in beside T3 (all through @agentlab/t3/auth, which
// only the accounts entry imports); the gate asks it to for "Open T3" on the cluster domain; the hub's "Open T3" lands
// signed in and says which T3 apps each agent has paired. No device is unpaired and no session lost by any of it.
import { Layer } from 'effect';
import { PairingController } from './controller.ts';
import { PairingClient, type BrowserSession } from './gate.client.ts';
import { PairingHubController } from './hub.controller.ts';

// The Accounts side (it needs the agent's context) and the gate's side over its ask.
export const PairingLayer = (ask: BrowserSession) =>
  Layer.mergeAll(PairingController.layer, PairingHubController.layer, PairingClient.layer(ask));

export { PairingController } from './controller.ts';
export { PairingOpenController, type OpenOptions } from './open.controller.ts';
export { PairingHubController } from './hub.controller.ts';
export { PairingService } from './service.ts';
export { PairingClient, type Browser as GateBrowser, type BrowserSession } from './gate.client.ts';
export { openT3, t3Apps, t3Path, type Browser, type Opened } from './utils/open.ts';
export * as pairing from './utils/pairing.ts';
