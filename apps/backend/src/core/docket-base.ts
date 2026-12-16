// What every part of the Docket service is built on: the database, the clock, the cluster and the log. The queue's jobs
// are DocketJobs.
import { Context, Layer } from 'effect';
import type { Base } from './base.ts';

export class DocketBase extends Context.Service<DocketBase, Base>()('agentlab/DocketBase') {
  static layer(base: Base): Layer.Layer<DocketBase> {
    return Layer.succeed(DocketBase, base);
  }
}
