// The service's settings, from its environment (to be rendered by agentctl into the person's channels container).
import { CHANNELS_PORT } from '@agentlab/core/channels';

export interface Keys {
  control: string;
  companions: ReadonlyMap<string, string>; // companion name -> its key
}

export interface Env {
  port: number;
  data: string; // <data>/channels/<person> mounted at /data: channels.db, files/, spool/
  secrets: string; // <data>/secrets/channels mounted read-only: <channel id>/<secret files>
  keys: string; // control.key, and companions/<name>.key for each companion that may attach
  queueKey: string; // the password of the service's own Valkey user on the person's channels queue
  config: string; // the person's channels as agentctl renders them (config.ts)
  approvalKey: string; // its Ed25519 private key for the person's own presses of a watch's buttons
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  return {
    port: Number(env['CHANNELS_PORT'] ?? CHANNELS_PORT),
    data: env['CHANNELS_DATA'] ?? '/data',
    secrets: env['CHANNELS_SECRETS'] ?? '/secrets',
    keys: env['CHANNELS_KEYS'] ?? '/keys',
    queueKey: env['CHANNELS_QUEUE_KEY'] ?? '/keys/queue/channels.key',
    config: env['CHANNELS_CONFIG'] ?? '/config/channels.json',
    approvalKey: env['CHANNELS_APPROVAL_KEY'] ?? '/keys/approval.key',
  };
}
