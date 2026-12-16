// What the features' services are built on: the database, the clock (ms), the cluster and the log.
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import { Context, Layer } from 'effect';
import type { Db } from './database.ts';

export interface Base {
  db: Db;
  now: () => number;
  cluster: () => ClusterJson;
  log: Logger;
}

export class HubBase extends Context.Service<HubBase, Base>()('hub/HubBase') {
  static layer(base: Base): Layer.Layer<HubBase> {
    return Layer.succeed(HubBase, base);
  }
}
