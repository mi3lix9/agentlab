// privileges.exec runs the command again with the environment as the update left it: the pulled code reads the update's
// start, the commit it came from and the release to go back to from there.
import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

const SRC = join(resolve(import.meta.dir, '..', '..', '..', '..'), 'apps', 'agentctl', 'src');

test('a variable set (or removed) after start reaches the command it hands over to', () => {
  const script = `
    import { Effect } from 'effect';
    import { Config } from ${JSON.stringify(join(SRC, 'core', 'config.ts'))};
    import { Util } from ${JSON.stringify(join(SRC, 'core', 'util.ts'))};
    import { PrivilegesService } from ${JSON.stringify(join(SRC, 'features', 'privileges', 'index.ts'))};
    const util = Util.make();
    const privileges = PrivilegesService.make(util, Config.make(util), Effect.succeed(false));
    process.env['EXEC_ENV_SET'] = 'later';
    delete process.env['EXEC_ENV_GONE'];
    Effect.runSync(privileges.exec(['sh', '-c', 'echo set=$EXEC_ENV_SET gone=[$EXEC_ENV_GONE]']));
  `;
  const p = Bun.spawnSync([process.execPath, '-e', script], {
    env: { ...process.env, EXEC_ENV_GONE: 'before' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(p.stderr.toString()).toBe('');
  expect(p.stdout.toString().trim()).toBe('set=later gone=[]');
  expect(p.exitCode).toBe(0);
});
