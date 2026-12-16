// The hub's side: what the Storage page asks of the host (the controller names each one as a wide event). The host's
// side, measuring and alerting, is applier.service.ts.
import { Context, Effect, Layer } from 'effect';
import { refusing, type Refusal } from '@/core/answer.ts';
import type { Host } from '@/core/host-client.ts';
import { cleanNow, diskImage, rescan, retryConvert, type DiskAction } from './utils/actions.ts';

type Said = Effect.Effect<string, Refusal>; // the toast text

interface Storage {
  readonly rescan: (host: Host) => Said;
  readonly clean: (host: Host) => Said;
  readonly retryConvert: (host: Host, by: string, disk: string) => Said;
  readonly diskImage: (host: Host, by: string, disk: string, what: DiskAction) => Said;
}

export class StorageService extends Context.Service<StorageService, Storage>()('agentlab/storage/StorageService') {
  static readonly make = Effect.sync((): Storage => ({
    rescan: (host) => Effect.tryPromise({ try: () => rescan(host), catch: refusing }),
    clean: (host) => Effect.tryPromise({ try: () => cleanNow(host), catch: refusing }),
    retryConvert: (host, by, disk) => Effect.tryPromise({ try: () => retryConvert(host, by, disk), catch: refusing }),
    diskImage: (host, by, disk, what) =>
      Effect.tryPromise({ try: () => diskImage(host, by, disk, what), catch: refusing }),
  }));

  static readonly layer: Layer.Layer<StorageService> = Layer.effect(this, this.make);
}
