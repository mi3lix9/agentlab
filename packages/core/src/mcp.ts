// The docket-mcp relay (the stdio MCP server Claude Code and Codex start inside the agent) posts each JSON-RPC message
// to the Accounts app on loopback; the Accounts app adds the companion the chat's thread is granted to and passes it
// to the Docket service over the link. Not a contract call: the body is one MCP message as is.
export const RELAY_URL = 'http://127.0.0.1:8793/mcp';
export const RELAY_PORT = 8793;
export const KEY_FILE = '.config/agent/docket-mcp-key'; // under the agent's home; sent as "Authorization: Bearer <key>"
export const THREAD_HEADER = 'x-docket-thread'; // T3CODE_THREAD_ID, which T3 puts in each chat's environment

// The relay answers a message it could not deliver with a JSON-RPC error of this code, so a chat never hangs.
export const UNREACHABLE = -32000;

// The channels MCP server's relay (the stdio `channels-mcp`): the same key, thread header and port, its own path.
export const CHANNELS_RELAY_URL = 'http://127.0.0.1:8793/mcp/channels';
