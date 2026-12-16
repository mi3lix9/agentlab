// The compose files agentctl rendered from cluster.toml (read-only; edits belong in cluster.toml).
import { join } from 'node:path';

export interface Stack {
  id: string;
  modified: number;
}

export const composeFile = (rendered: string, sid: string): string =>
  join(rendered, 'compose', sid, 'docker-compose.yml');
