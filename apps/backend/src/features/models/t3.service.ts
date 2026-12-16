// The agent's T3 as the Accounts app reaches it: @agentlab/t3's client, CLI and auth on the app's paths and shell,
// made per call so a test that moves T3 (its endpoint, its shell) is followed.
import { join } from 'node:path';
import { APPROVAL_REQUIRED, checksRoot, client, endedBy, inAgent, T3, T3Unreachable } from '@agentlab/t3';
import * as auth from '@agentlab/t3/auth';
import { parse } from '@agentlab/t3/db/limits';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx, type Ctx, type T3Access } from '@/core/agent-ctx.ts';
import { readSettings } from './utils/settings.ts';

type Owner = Pick<Ctx, 'env' | 'paths' | 'sh'>;

export class ModelsT3Service extends Context.Service<ModelsT3Service, T3Access>()('agentlab/models/ModelsT3Service') {
  // `of` returns the Ctx the access is part of.
  static make(of: () => Owner): T3Access {
    const exec: Parameters<typeof inAgent>[0]['exec'] = (argv, opts) => of().sh.exec(argv, opts);
    const userdata = () => join(of().paths.t3Home, 'userdata');
    const modelSettings = () => {
      const { paths } = of();
      return readSettings({ models: paths.modelSettings, agent: paths.settings });
    };
    return {
      client: () => {
        const { env, paths } = of();
        return client({
          home: paths.t3Home,
          userdata: userdata(),
          db: paths.t3Db,
          workspace: env.workspace,
          mcp: env.t3Mcp,
          exec,
          state: paths.state,
          modelSettings,
          url: env.t3Url,
          supervisor: env.supervisorConf,
        });
      },
      cli: () => {
        const { env, paths } = of();
        return inAgent({ home: paths.t3Home, workspace: env.workspace, exec });
      },
      userdata,
      auth,
      limit: parse,
      endedBy,
      unreachable: (why) => T3Unreachable.of(why),
      modelSettings,
      approvalRequired: APPROVAL_REQUIRED,
      checksRoot: () => checksRoot(of().paths.state),
    };
  }

  static layer(of: () => Owner): Layer.Layer<ModelsT3Service> {
    return Layer.succeed(this, this.make(of));
  }

  // the agent's T3 client as the services that take T3 ask for it
  static readonly clientLayer = Layer.effect(
    T3,
    Effect.map(AgentCtx, (ctx) => ctx.t3.client()),
  );
}
