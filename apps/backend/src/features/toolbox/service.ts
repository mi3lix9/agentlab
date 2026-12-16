// The agent's toolbox: the programs that keep its tools working, each started by its own command (entry/agent-tools):
// the lazy browser MCP server, the on-demand Docker proxy, the cloning `git worktree add`, the heavy-tool shim links
// and the update of the tools and T3 (the agent-worker's `tools-update` job). Most answer to an agent's own command
// line or protocol, so only the update, a job, writes a wide event.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { ToolboxBrowserService } from './browser.service.ts';
import { ToolboxDockerService } from './docker.service.ts';
import { ToolboxShimsService } from './shims.service.ts';
import { ToolboxUpdaterService } from './updater.service.ts';
import { ToolboxWaiterService } from './waiter.service.ts';
import { ToolboxWorktreeService } from './worktree.service.ts';
import type { Step } from './utils/updater.ts';
import { settingsFrom } from './utils/updater.ts';

export class ToolboxService extends Context.Service<
  ToolboxService,
  {
    readonly browser: Effect.Effect<void, CheckFailed>; // serves the MCP session on stdio until it ends
    readonly dockerProxy: Effect.Effect<never, CheckFailed>; // listens, for as long as it runs
    readonly worktree: (argv: readonly string[]) => Effect.Effect<number>; // `git worktree add`'s exit code
    readonly shims: Effect.Effect<never, CheckFailed>; // keeps the links, for as long as it runs
    readonly update: Effect.Effect<Step, CheckFailed>; // one check: the tools when due, then T3 and the pool
  }
>()('agentlab/toolbox/ToolboxService', {
  make: Effect.gen(function* make() {
    const browser = yield* ToolboxBrowserService;
    const docker = yield* ToolboxDockerService;
    const worktree = yield* ToolboxWorktreeService;
    const shims = yield* ToolboxShimsService;
    const updater = yield* ToolboxUpdaterService;
    const waiter = yield* ToolboxWaiterService;
    const settings = settingsFrom();
    return {
      browser: browser.serve().pipe(Effect.mapError(failing('browser'))),
      dockerProxy: docker.serve.pipe(Effect.mapError(failing('docker proxy'))),
      worktree: worktree.run,
      shims: shims.keep.pipe(Effect.mapError(failing('shim sync'))),
      update: Effect.gen(function* checking() {
        if (yield* updater.due(settings)) yield* updater.updateTools();
        const state = yield* waiter.step(yield* updater.processes);
        yield* updater.alignPool();
        return state;
      }).pipe(Effect.mapError(failing('tools update')), wide('agent.toolbox.update')),
    };
  }),
}) {
  static readonly layer: Layer.Layer<
    ToolboxService,
    never,
    | ToolboxBrowserService
    | ToolboxDockerService
    | ToolboxWorktreeService
    | ToolboxShimsService
    | ToolboxUpdaterService
    | ToolboxWaiterService
  > = Layer.effect(this, this.make);
}
