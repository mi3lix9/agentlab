// The tunnel feature: a quick tunnel to the server (its program fetched when missing), and the end-to-end check of the
// address the agent will use.
import { Layer } from 'effect';
import { TunnelCheckService } from './check.service.ts';
import { TunnelCloudflaredService } from './cloudflared.service.ts';
import { TunnelService } from './service.ts';

// The tunnel services; they need the core's programs.
export const TunnelLayer = Layer.mergeAll(
  TunnelService.layer,
  TunnelCheckService.layer,
  TunnelCloudflaredService.layer,
);

export { TunnelCheckService } from './check.service.ts';
export { TunnelCloudflaredService } from './cloudflared.service.ts';
export { TunnelFailed } from './errors.ts';
export { TunnelService } from './service.ts';
export { CLOUDFLARED_VERSION } from './utils/cloudflared.ts';
export type { Checked, Opened } from './utils/types.ts';
