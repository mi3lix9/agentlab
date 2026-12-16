// What the bridge is given and what it hands back.

export interface Command {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface BridgeOptions {
  host: string; // 127.0.0.1: only the tunnel on this computer reaches it
  port: number;
  token: string;
  server: Command;
  maxSessions?: number;
  idleMs?: number; // a session nobody used for this long is closed, and its server with it
  said?: (line: string) => void; // what happened, for the log: never a token or a message's content
}

export interface Bridge {
  port: number;
  sessions(): number;
}
