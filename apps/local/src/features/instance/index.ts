// The instance feature: the running server and its quick tunnel, in this one process.
import { Layer } from 'effect';
import { HubLayer } from '@/features/hub/index.ts';
import { ServerLayer } from '@/features/server/index.ts';
import { TunnelLayer } from '@/features/tunnel/index.ts';
import { InstanceService } from './service.ts';

// The instance service, with the hub, the server and the tunnel it runs; it needs the core.
export const InstanceLayer = InstanceService.layer.pipe(
  Layer.provide(Layer.mergeAll(HubLayer, ServerLayer, TunnelLayer)),
);

export { InstanceFailed } from './errors.ts';
export { InstanceService } from './service.ts';
