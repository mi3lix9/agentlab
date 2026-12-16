// The GitHub App's identity, the companion's: its client built from the App's id and key in Secrets and kept until they
// change, and the status the hub shows of that connection. The agent's own `gh` sign-in is another identity (utils/gh.ts).
import type { GithubStatus } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { GithubAppClient, type GitHub } from './app.client.ts';
import { GithubSecrets } from './utils/secrets.ts';

export class GithubService extends Context.Service<
  GithubService,
  {
    // the App client, rebuilt when its secrets changed; null (and the status says why) while they are not set
    readonly app: Effect.Effect<GitHub | null>;
    // what the last read of GitHub found: the one object the hub's heartbeat reads, changed in place
    readonly status: GithubStatus;
  }
>()('agentlab/github/GithubService', {
  make: Effect.gen(function* make() {
    const secrets = yield* GithubSecrets;
    const client = yield* GithubAppClient;
    const status: GithubStatus = { ready: false, bot: '', accounts: [], at: 0, error: '' };
    let cached: { with: string; app: GitHub } | undefined;
    const app = Effect.sync((): GitHub | null => {
      const ident = secrets.appId();
      const pem = secrets.appKey();
      if (!ident || !pem) {
        Object.assign(status, { ready: false, error: 'not set up' });
        return null;
      }
      const made = `${ident}\n${pem}`;
      if (cached?.with !== made) cached = { with: made, app: client.connect(ident, pem).plain };
      return cached.app;
    });
    return { app, status };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(GithubAppClient.layer));
}
