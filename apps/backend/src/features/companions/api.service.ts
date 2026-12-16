// The companion's API for the hub, on its agent's network (utils/api.ts): served on the companion's port for as long as
// the caller holds the app it returns.
import type { ListenError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { CompanionConfig } from '@/core/companion-config.ts';
import { Http } from '@/core/http.ts';
import { build } from './utils/api.ts';

export class CompanionsApiService extends Context.Service<
  CompanionsApiService,
  { readonly serve: Effect.Effect<FastifyInstance, ListenError> }
>()('agentlab/companions/CompanionsApiService', {
  make: Effect.gen(function* make() {
    const http = yield* Http;
    const config = yield* CompanionConfig;
    return {
      serve: Effect.gen(function* serving() {
        const api = build();
        yield* http.serve(api, { host: '0.0.0.0', port: config.API_PORT });
        return api;
      }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<CompanionsApiService, never, Http | CompanionConfig> = Layer.effect(
    this,
    this.make,
  );
}
