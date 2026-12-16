// The saved setup's shape: what to share, its port, its token and which hub's relay it reports to. An install from before
// the relay (version 1: it was reached by Tailscale, ngrok or a Cloudflare Tunnel) is read as version 2 with its token,
// folders and name kept and no hub yet: the hub's command pairs it, and the connector keeps working with the same token.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { COMPUTER_ID, CONNECTOR_NAME } from '@agentlab/core/local-rules';
import { ComputerToken, LocalLevelSchema } from '@agentlab/core/local';

export const DEFAULT_PORT = 8000;

const Shared = {
  name: z.string().regex(CONNECTOR_NAME), // what the hub calls this computer
  level: LocalLevelSchema,
  folders: z.array(z.string().min(1)), // files only: what it may read and change
  port: z.int().min(1).max(65535),
  token: ComputerToken,
};

export const ConfigSchema = z.object({
  version: z.literal(2),
  ...Shared,
  hub: z.string().default(''), // the hub's public relay address; '' until paired
  id: z.union([z.literal(''), z.string().regex(COMPUTER_ID)]).default(''), // this computer's id on the relay
});
export type Config = z.infer<typeof ConfigSchema>;

const ConfigV1 = z.object({ version: z.literal(1), ...Shared });

// either version, as it is in the file
export const SavedConfig = z.union([ConfigSchema, ConfigV1]);

export const newToken = (): string => randomBytes(32).toString('hex');

export const paired = (c: Config): boolean => c.hub !== '' && c.id !== '';

// The saved setup as version 2, and whether it was read from version 1 (and so is saved again).
export function upgraded(read: z.output<typeof SavedConfig>): { config: Config; moved: boolean } {
  if (read.version === 2) return { config: read, moved: false };
  const config: Config = {
    version: 2,
    name: read.name,
    level: read.level,
    folders: read.folders,
    port: read.port,
    token: read.token,
    hub: '',
    id: '',
  };
  return { config, moved: true };
}
