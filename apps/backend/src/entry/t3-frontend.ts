// Start the T3 frontend server: the build the host made, served to the T3 desktop signed. T3_FRONTEND_BUILDS is the folder
// whose `current` names the build, T3_FRONTEND_KEY the private key (made on first start), T3_FRONTEND_PORT the port,
// T3_FRONTEND_HUB the hub address its reads are made on and T3_FRONTEND_HUB_IDENTITY (forward | none) whose footing they
// are made on (agentctl's render sets both from the access method; without them the reads are not answered).
import { t3FrontendHub } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import { Effect, Layer } from 'effect';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { Config } from '@/core/config.ts';
import { Log } from '@/core/log.ts';
import { T3FrontendService, type FrontendOptions } from '@/features/t3-frontend/index.ts';

const DEFAULT_CLUSTER = '/etc/agentlab/cluster.json';
const DEFAULT_RELEASE = '/opt/agentlab/releases/current';

// The release this server runs from: the folder the `current` link names, or `dev` when it is not a deployed one.
function releaseName(link: string): string {
  try {
    return basename(realpathSync(link));
  } catch {
    return 'dev';
  }
}

// The hub reads the overlay makes through this server: only when the render named both the address and the footing.
export function hubReadOf(env: Record<string, string | undefined>): FrontendOptions['hubRead'] {
  const url = env['T3_FRONTEND_HUB'] ?? '';
  const identity = env['T3_FRONTEND_HUB_IDENTITY'];
  return url && (identity === 'forward' || identity === 'none')
    ? { url: url.replace(/\/+$/, ''), identity }
    : undefined;
}

export const main = Effect.gen(function* frontendProgram() {
  const [log, config] = [yield* Log, yield* Config];
  yield* config.ready;
  const port = Number(process.env['T3_FRONTEND_PORT'] || 8080);
  const frontend = yield* T3FrontendService.make({
    root: process.env['T3_FRONTEND_BUILDS'] || '/build',
    keyFile: process.env['T3_FRONTEND_KEY'] || '/secrets/key.pem',
    hub: () => t3FrontendHub(config.cluster()),
    version: () => releaseName(process.env['T3_FRONTEND_RELEASE'] || DEFAULT_RELEASE),
    hubRead: hubReadOf(process.env),
  });
  yield* frontend.serve(port);
  log.info(`t3 frontend listening on :${port}, fingerprint ${frontend.identity.fingerprint}`);
  return yield* Effect.never;
});

if (import.meta.main) {
  const log = Log.layer('t3-frontend');
  const config = Config.layer(process.env['AGENTLAB_CLUSTER'] || DEFAULT_CLUSTER).pipe(Layer.provide(log));
  runMain(Effect.scoped(main).pipe(Effect.provide(Layer.mergeAll(log, config))));
}
