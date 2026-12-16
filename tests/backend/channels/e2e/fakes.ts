// The far ends of a channels service under test, run in a container of their own on its network: Slack's Web API and a
// Socket Mode link (on SLACK_PORT, the service's api-url.txt pointing here) and a GOWA (FakeGOWA over HTTP on GOWA_PORT).
// The real transports reach them over the network as they reach the real ones.
import type { ServerWebSocket } from 'bun';
import { FakeGOWA } from '@agentlab/platform/chat/whatsapp/fake';

export const SLACK_PORT = 8080;
export const GOWA_PORT = 3000;
export const SLACK_HOST = 'slack-fake';

const TEAM = { team_id: 'T0FAKE', team: 'Fake', url: 'https://fake.slack.com/', user_id: 'B0LEAFY', bot_id: 'BFAKE' };

// What the Web API answers: auth.test as the bot, the Socket Mode link's address, an empty list for the rest.
function slackApi(method: string): Response {
  if (method === 'auth.test') return Response.json({ ok: true, ...TEAM, response_metadata: { scopes: '' } });
  if (method === 'apps.connections.open')
    return Response.json({ ok: true, url: `ws://${SLACK_HOST}:${SLACK_PORT}/link` });
  if (method === 'conversations.open') return Response.json({ ok: true, channel: { id: 'D_OWNER' } });
  return Response.json({ ok: true, channels: [], members: [], messages: [], response_metadata: { next_cursor: '' } });
}

function serveSlack(): void {
  const links = new Set<ServerWebSocket>();
  Bun.serve({
    port: SLACK_PORT,
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === '/link') return server.upgrade(req) ? undefined : new Response('no upgrade', { status: 400 });
      return slackApi(path.replace(/^\/api\//, ''));
    },
    websocket: {
      open(ws) {
        links.add(ws);
        ws.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0FAKE' } }));
      },
      message() {},
      close(ws) {
        links.delete(ws);
      },
    },
  });
  // Slack pings its Socket Mode links; a client that hears nothing for a while takes the link for dead
  setInterval(() => {
    for (const ws of links) ws.ping();
  }, 5_000);
}

function serveGowa(device: string): void {
  const gowa = new FakeGOWA(device);
  Bun.serve({
    port: GOWA_PORT,
    // JSON bodies only: what connecting and staying connected send (no uploads here)
    async fetch(req) {
      const body = req.method === 'GET' ? undefined : await req.text();
      return gowa.fetch(req.url, { method: req.method, ...(body === undefined ? {} : { body }) });
    },
  });
}

if (import.meta.main) {
  serveSlack();
  serveGowa(process.env['GOWA_DEVICE'] ?? 'leafy');
  console.log('fakes up');
}
