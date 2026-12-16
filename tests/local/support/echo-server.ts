// A small stdio MCP server for the bridge's tests: one tool that echoes, and a line on stderr when it starts.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'echo', version: '1.0.0' });
server.registerTool('echo', { inputSchema: { text: z.string() } }, ({ text }) => ({
  content: [{ type: 'text', text: `echo: ${text}` }],
}));
process.stderr.write(`echo server ${process.pid} started\n`);
await server.connect(new StdioServerTransport());
