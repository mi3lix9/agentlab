// The agent's supervisord programs the Accounts app starts and stops: the account pool, code mode.
import type { Exec } from '@/core/shell.ts';
import { Shell } from '@/core/shell.ts';
import { Context, Effect, Layer } from 'effect';

// What it asks of a shell: a program and its arguments.
interface Executing {
  exec(argv: string[]): Effect.Effect<Exec>;
}

export interface SupervisorApi {
  // starts or stops `program` so it runs exactly when `on`
  supervise(program: string, on: boolean): Effect.Effect<void>;
}

const statusOf = (conf: string, program: string): string[] => ['supervisorctl', '-c', conf, 'status', program];

// the command that makes `program` run exactly when `on`, given its status; none when it already does
const changeOf = (conf: string, program: string, status: string, on: boolean): string[] | undefined => {
  const running = status.includes('RUNNING') || status.includes('STARTING');
  return on === running ? undefined : ['supervisorctl', '-c', conf, on ? 'start' : 'stop', program];
};

export class Supervisor extends Context.Service<Supervisor, SupervisorApi>()('agentlab/Supervisor') {
  // `conf`: the supervisord config the agent's supervisorctl reads
  static make(shell: Executing, conf: string): SupervisorApi {
    return {
      supervise: (program, on) =>
        Effect.gen(function* supervising() {
          const status = (yield* shell.exec(statusOf(conf, program))).stdout;
          const change = changeOf(conf, program, status, on);
          if (change) yield* shell.exec(change);
        }),
    };
  }

  static layer(conf: string): Layer.Layer<Supervisor, never, Shell> {
    return Layer.effect(
      Supervisor,
      Effect.map(Effect.service(Shell), (shell) => Supervisor.make(shell, conf)),
    );
  }
}

// Starts or stops program so it runs exactly when `on`, through the shell `sh` of the Accounts app's context.
export const supervise = async (
  ctx: { sh: { exec(argv: string[]): Promise<Exec> }; env: { supervisorConf: string } },
  program: string,
  on: boolean,
): Promise<void> => {
  const conf = ctx.env.supervisorConf;
  const change = changeOf(conf, program, (await ctx.sh.exec(statusOf(conf, program))).stdout, on);
  if (change) await ctx.sh.exec(change);
};
