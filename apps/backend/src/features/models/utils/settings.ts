// The owner's model settings from their two files: the feature's own and the agent's settings.json, where Token
// efficiency mode is `token_efficiency` (next to code_index; the rtk hook reads it too).
import { DEFAULT_SETTINGS, ModelSettings } from '@agentlab/core/models';
import { readJson } from '@agentlab/platform/files';
import { readSettings as readAgentSettings } from '@/features/agent-settings/index.ts';

export interface SettingsFiles {
  readonly models: string;
  readonly agent: string;
}

// The settings as saved; the defaults (Token efficiency mode on) for an agent that has none yet.
export function readSettings(files: SettingsFiles): ModelSettings {
  const own = (files.models && readJson(files.models, ModelSettings)) || DEFAULT_SETTINGS;
  return { ...own, enabled: readAgentSettings(files.agent)['token_efficiency'] !== false };
}
