// The agent's toolbox: its tools kept current, T3 moved onto new versions only while no chat runs, the browser MCP
// server started on first use, Docker on demand, cloned worktrees and the throttle's shim links. One service
// (service.ts); each program is a command of its own that dispatches to it.
import { Layer } from 'effect';
import { ToolboxBrowserService } from './browser.service.ts';
import { ToolboxDockerService } from './docker.service.ts';
import { ToolboxExecService } from './exec.service.ts';
import { ToolboxService } from './service.ts';
import { ToolboxShimsService } from './shims.service.ts';
import { ToolboxT3Client } from './t3.client.ts';
import { ToolboxToolsService } from './tools.service.ts';
import { ToolboxUpdaterService } from './updater.service.ts';
import { settingsFrom } from './utils/updater.ts';
import { ToolboxWaiterService } from './waiter.service.ts';
import { ToolboxWorktreeService } from './worktree.service.ts';

const running = ToolboxExecService.layer;
const updater = ToolboxUpdaterService.layer().pipe(
  Layer.provide(
    Layer.mergeAll(running, ToolboxT3Client.layer(), ToolboxToolsService.layer.pipe(Layer.provide(running))),
  ),
);

// Every program of the toolbox: the facade over the browser, the Docker proxy, the worktree, the shims and the updater.
export const ToolboxLayer = ToolboxService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      running,
      ToolboxBrowserService.layer(),
      ToolboxDockerService.layer().pipe(Layer.provide(running)),
      ToolboxWorktreeService.layer(),
      ToolboxShimsService.layer(),
      updater,
      ToolboxWaiterService.layer(settingsFrom()).pipe(Layer.provide(updater)),
    ),
  ),
);

export { ToolboxExecService } from './exec.service.ts';
export { ToolboxMigrateService } from './migrate.service.ts';
export { ToolboxService } from './service.ts';
export { SUPERVISOR, type Exec } from './utils/exec.ts';
