// The setup feature: pairs this computer with the hub, fetches cloudflared and starts the background service.
import { Layer } from 'effect';
import { HubLayer } from '@/features/hub/index.ts';
import { ServerLayer } from '@/features/server/index.ts';
import { ServiceLayer } from '@/features/service/index.ts';
import { TunnelLayer } from '@/features/tunnel/index.ts';
import { SetupService } from './service.ts';

// The setup service, with what it starts; it needs the core.
export const SetupLayer = SetupService.layer.pipe(
  Layer.provide(Layer.mergeAll(HubLayer, ServerLayer, ServiceLayer, TunnelLayer)),
);

export { SetupFailed } from './errors.ts';
export { SetupService, type ConnectFailed } from './service.ts';
export type { Connect } from './utils/connect.ts';
