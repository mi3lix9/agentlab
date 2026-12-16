// What T3 writes about itself in its userdata folder (~/.t3/userdata): the running server's start and version, its
// environment id and its settings. Read wherever that folder is mounted (the agent, the companion's read-only view).
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { readJsonLoose, readText } from '@agentlab/platform/files';
import { asRecord, asScalarString as str } from '@agentlab/platform/utils/json';
import { epochMs } from './db/index.ts';

export type Json = Record<string, unknown>;

// a JSON object T3 wrote; {} when the file is missing, broken or holds no object
const readJson = (path: string): Json => asRecord(readJsonLoose(path));

// When the running T3 server started, from its runtime file in T3's userdata folder (epoch ms, 0 when it says none).
export function serverStarted(userdata: string): number {
  try {
    return epochMs(readJson(join(userdata, 'server-runtime.json'))['startedAt']);
  } catch {
    return 0; // not a T3 time
  }
}

// The running server's own t3: a newer installed CLI refuses its database until the server restarts onto it.
export function binary(home: string): string {
  const v = str(readJson(join(home, 'userdata', 'server-runtime.json'))['serverVersion']);
  if (!v || v.includes('/')) return 't3';
  const path = join(home, 'runtime', 'versions', v, 't3');
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return 't3';
  }
}

// T3's environment id, for links into its app ('' until T3 has run).
export function environmentId(userdata: string): string {
  return (readText(join(userdata, 'environment-id')) ?? '').trim();
}

export function settings(userdata: string): Json {
  return readJson(join(userdata, 'settings.json'));
}

// T3's model manifest (its current models per driver, strongest first).
export function manifest(userdata: string): Json {
  return readJson(join(userdata, 'model-manifest.json'));
}
