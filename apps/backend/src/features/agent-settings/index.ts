// The agent-settings feature: the owner's env variables, where people reach the agent's tools, the agent's settings
// file, and the per-start configuration the container's entrypoint asks for (agent-config).
import { Layer } from 'effect';
import { AgentSettingsConfigService } from './config.service.ts';
import { AgentSettingsController } from './controller.ts';

// What the agent's settings need from the app: its AgentCtx.
export const AgentSettingsLayer = Layer.mergeAll(AgentSettingsController.layer, AgentSettingsConfigService.layer);

export { AgentSettingsConfigService } from './config.service.ts';
export { AgentSettingsController } from './controller.ts';
export { AgentConfigInvalid } from './errors.ts';
export { AgentSettingsService } from './service.ts';
export * as envfile from './utils/envfile.ts';
export { publicUrl, published } from './utils/public-url.ts';
export { readSettings, SETTINGS, writeSetting } from './utils/settings.ts';
