// Reading cluster.json: validated, re-read when it changes, and a broken file keeps the last good one.
import { readFileSync, statSync } from 'node:fs';
import { ClusterJson } from './schema.ts';

export const DEFAULT_PATH = '/etc/agentlab/cluster.json';

export function readCluster(path: string): ClusterJson {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return ClusterJson.parse(parsed);
}

export class ClusterFile {
  readonly path: string;
  private readonly onError: (why: string) => void;
  private good: ClusterJson | undefined;
  private seen = '';

  constructor(path: string, onError: (why: string) => void = () => undefined) {
    this.path = path;
    this.onError = onError;
  }

  // The current cluster; throws only when no good version was ever read.
  get(): ClusterJson {
    let stamp: string;
    try {
      const st = statSync(this.path);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch (error) {
      return this.keep(`${this.path}: ${String(error)}`);
    }
    if (stamp === this.seen && this.good) return this.good;
    try {
      this.good = readCluster(this.path);
      this.seen = stamp;
      return this.good;
    } catch (error) {
      this.seen = stamp; // one report per broken version
      return this.keep(`${this.path} is not a valid cluster.json: ${String(error)}`);
    }
  }

  private keep(why: string): ClusterJson {
    this.onError(why);
    if (!this.good) throw new Error(why);
    return this.good;
  }
}
