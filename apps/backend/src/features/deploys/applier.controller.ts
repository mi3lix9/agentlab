// The host API's job-log route: the tail of a job's log, which the hub reads by the job's id.
import { host as calls } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { JOB_LOG_TAIL } from '@/core/utils/host-settings.ts';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { DeploysApplierService } from './applier.service.ts';

export class DeploysApplierController extends Context.Service<
  DeploysApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/deploys/DeploysApplierController', {
  make: Effect.gen(function* make() {
    const deploys = yield* DeploysApplierService;
    return {
      routes: [
        hostRoute(calls.jobLog, (input) => Effect.map(deploys.log(input.id, JOB_LOG_TAIL), (text) => ({ text }))),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<DeploysApplierController, never, DeploysApplierService> = Layer.effect(
    this,
    this.make,
  );
}
