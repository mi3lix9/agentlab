// A line on the hub's event feed, through the host's API: the host writes the feed's file and nobody else does.
import { client } from '@agentlab/core';
import { host } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { hostSocket, type Cluster } from '@/core/config.ts';

export interface StorageEvents {
  // the feed is a courtesy: a conversion never stops for it (the host is down or being updated)
  event(cfg: Cluster, title: string, detail?: string, ok?: boolean): Effect.Effect<void>;
}

export class StorageEventsService extends Context.Service<StorageEventsService, StorageEvents>()(
  'agentlab/storage/StorageEventsService',
) {
  static make(): StorageEvents {
    return {
      event: (cfg, title, detail = '', ok = true) =>
        Effect.tryPromise(async () => {
          const api = client({ event: host.event }, { base: 'http://host', unix: hostSocket(cfg), timeoutMs: 3000 });
          await api.event({ kind: 'storage', title: title.slice(0, 300), detail: detail.slice(0, 1000), ok });
        }).pipe(Effect.ignore),
    };
  }

  static layer: Layer.Layer<StorageEventsService> = Layer.sync(StorageEventsService, () => StorageEventsService.make());
}
