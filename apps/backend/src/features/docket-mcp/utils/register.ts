// The agent's MCP servers in Claude Code and Codex: which servers the Accounts app registers (stdio relays in the agent
// image) and the block each one has in Codex's config.
export interface Served {
  name: string;
  relay: string; // its stdio relay in the image
  begin: string;
  end: string;
  toolTimeoutS?: number; // Codex's default (60 s) is too short for a tool that waits on the host
}

export const DOCKET_SERVER: Served = {
  name: 'docket', // one of connectors.RESERVED
  relay: '/usr/local/bin/docket-mcp',
  begin: '# BEGIN agent-docket (managed by the Accounts app; edits are overwritten)',
  end: '# END agent-docket',
};
export const CHANNELS_SERVER: Served = {
  name: 'channels', // one of connectors.RESERVED
  relay: '/usr/local/bin/channels-mcp',
  begin: '# BEGIN agent-channels (managed by the Accounts app; edits are overwritten)',
  end: '# END agent-channels',
  toolTimeoutS: 360,
};

// Codex's config with our block added (or taken out); undefined when there is nothing to take out. T3 hands a stdio
// server the chat's T3CODE_THREAD_ID, as the relay needs.
export function withBlock(config: string, add: boolean, s: Served): string | undefined {
  let text = config;
  const start = text.indexOf(s.begin);
  const end = text.indexOf(s.end);
  if (start !== -1 && end !== -1) text = text.slice(0, start) + text.slice(end + s.end.length);
  else if (!add) return undefined;
  if (!add) return text.trim() ? `${text.trim()}\n` : '';
  const timeout = s.toolTimeoutS ? `tool_timeout_sec = ${s.toolTimeoutS}\n` : '';
  const block = `${s.begin}\n[mcp_servers.${s.name}]\ncommand = ${JSON.stringify(s.relay)}\nstartup_timeout_sec = 60\n${timeout}${s.end}`;
  return `${text.trim() ? `${text.trim()}\n\n` : ''}${block}\n`;
}
