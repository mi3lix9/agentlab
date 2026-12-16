// The toolbox's service dispatches each program of the agent's tools; `git worktree add` answers with its exit code.
import { expect, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { ToolboxLayer, ToolboxService } from '#backend/src/features/toolbox/index.ts';

test('`agent-git-worktree` with anything but `add` says its usage and exits 2', async () => {
  const written: string[] = [];
  spyOn(process.stderr, 'write').mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
  const code = await Effect.runPromise(
    Effect.flatMap(Effect.service(ToolboxService), (t) => t.worktree(['remove'])).pipe(Effect.provide(ToolboxLayer)),
  );
  expect(code).toBe(2);
  expect(written.join('')).toContain('usage: agent-git-worktree add');
});
