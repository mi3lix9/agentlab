// The owner's agent settings (~/.config/agent/settings.json: code mode, the code index, Token efficiency mode, the Docket
// tools of the agent's own chats): the one place the file is read and written.
import { join } from 'node:path';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { writeText } from '@/core/files.ts';

export const SETTINGS = join('.config', 'agent', 'settings.json'); // in the home

// The settings as saved; {} when there is no file ('' names none) or it is broken.
export function readSettings(file: string): Record<string, unknown> {
  const got = file ? readJsonLoose(file) : undefined;
  return isRecord(got) ? got : {};
}

// One setting saved, the others kept.
export function writeSetting(file: string, key: string, value: unknown): void {
  writeText(file, JSON.stringify({ ...readSettings(file), [key]: value }, null, 1));
}
