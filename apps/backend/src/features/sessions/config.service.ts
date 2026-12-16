// cluster.json as the gate sees it: re-read on change, a broken file keeps the last good one, and before any good one
// there is no config at all (every request is denied).
import { ClusterFile, type ClusterJson } from '@agentlab/platform/cluster';
import { Failing, type Logger } from '@agentlab/platform/log';
import { Context, Layer } from 'effect';
import { Config } from './utils/config.ts';

export interface SessionsConfig {
  // the current config, or undefined while no good cluster.json was ever read
  readonly current: () => Config | undefined;
}

export class SessionsConfigService extends Context.Service<SessionsConfigService, SessionsConfig>()(
  'agentlab/sessions/SessionsConfigService',
) {
  static make(path: string, log: Logger): SessionsConfig {
    const failing = new Failing(log);
    const views = new WeakMap<ClusterJson, Config>();
    let errors = 0; // reads that failed, so far
    const file = new ClusterFile(path, (why) => {
      errors += 1;
      failing.failed('reading cluster.json', why);
    });
    return {
      current: () => {
        const errorsBefore = errors;
        let raw: ClusterJson;
        try {
          raw = file.get();
        } catch {
          return undefined;
        }
        if (errors === errorsBefore) failing.worked('reading cluster.json');
        let view = views.get(raw);
        if (!view) {
          view = new Config(raw);
          views.set(raw, view);
          log.info(`config loaded: mode ${view.mode}, ${view.agents.size} agents`);
        }
        return view;
      },
    };
  }

  static layer(config: SessionsConfig): Layer.Layer<SessionsConfigService> {
    return Layer.succeed(SessionsConfigService, config);
  }
}
