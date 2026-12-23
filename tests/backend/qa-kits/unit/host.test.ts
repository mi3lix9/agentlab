// Which of the agent's T3 projects have a kit row: those with a GitHub repository, one for each repository.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { Effect } from 'effect';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { QaKitsHostService } from '#backend/src/features/qa-kits/host.service.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';
import { writeProjects } from '#tests/support/accounts/t3-fixture.ts';

const ctx = testCtx();

afterAll(() => {
  rmSync(ctx.env.home, { recursive: true, force: true });
});

const host = () => Effect.runSync(QaKitsHostService.make.pipe(Effect.provideService(AgentCtx, ctx)));

test('one row for each GitHub repository, from its shortest folder; none without T3', async () => {
  const origins: Record<string, string> = {
    '/workspace/web': 'git@github.com:acme/web.git',
    '/workspace/web/packages/ui': 'git@github.com:acme/web.git',
    '/workspace/api': 'https://github.com/acme/api',
    '/workspace/elsewhere': 'https://git.example.com/acme/other.git',
  };
  ctx.sh.answer = (argv) => {
    const origin = origins[argv[2] ?? ''];
    return origin ? { code: 0, stdout: `${origin}\n`, stderr: '' } : { code: 128, stdout: '', stderr: '' };
  };
  expect(await Effect.runPromise(host().projects)).toEqual([]);
  mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
  writeProjects(
    ctx.paths.t3Db,
    ['/workspace/web/packages/ui', '/workspace/web', '/workspace/api', '/workspace/elsewhere', '/workspace/plain'].map(
      (root, i) => ({ id: `p${i}`, root }),
    ),
  );
  expect(await Effect.runPromise(host().projects)).toEqual([
    { repo: 'acme/api', project: '/workspace/api' },
    { repo: 'acme/web', project: '/workspace/web' },
  ]);
});
