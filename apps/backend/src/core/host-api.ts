// Where the host API listens: a unix socket only the hub's group may open (0660, root's, in the group of the hub's own
// data folder, which agentctl gives the hub's uid); a socket left from a run before is replaced.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chmod, chown, rm } from '@agentlab/platform/files/fs';
import type { FsError, ListenError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Http } from './http.ts';
import type { Paths } from './utils/host-settings.ts';

export class HostApi extends Context.Service<
  HostApi,
  {
    readonly bind: (paths: Paths, server: FastifyInstance) => Effect.Effect<void, FsError | ListenError>;
  }
>()('agentlab/host/HostApi', {
  make: Effect.gen(function* make() {
    const http = yield* Http;
    return {
      bind: (paths: Paths, server: FastifyInstance) =>
        Effect.gen(function* binding() {
          yield* rm(paths.socket, { force: true });
          yield* http.serve(server, { path: paths.socket });
          const hubData = join(paths.data, 'hub', 'data');
          const group = statSync(existsSync(hubData) ? hubData : join(paths.data, 'hub')).gid;
          yield* chown(paths.socket, 0, group);
          yield* chmod(paths.socket, 0o660);
        }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<HostApi, never, Http> = Layer.effect(this, this.make);
}
