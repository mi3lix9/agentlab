// A Cloudflare quick tunnel (https://try.cloudflare.com): no account and no login, and a new address on every start,
// which the hub's relay hides from the agent. It is ready once cloudflared has said the address and registered a
// connection.
import { QUICK_TUNNEL } from '@agentlab/core/local-rules';

const ADDRESS = /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?![\w.-])/;

export function quickLine(
  state: { address: string; registered: boolean },
  line: string,
): { ready?: string; error?: string } {
  const found = ADDRESS.exec(line)?.[0];
  if (found && QUICK_TUNNEL.test(found) && !state.address) state.address = found;
  if (/Registered tunnel connection/i.test(line)) state.registered = true;
  if (state.address && state.registered) return { ready: state.address };
  if (/failed to request quick tunnel|error unmarshaling QuickTunnel|429 Too Many Requests/i.test(line)) {
    return { error: 'Cloudflare would not open a quick tunnel just now (it limits how often); it tries again' };
  }
  return /\bERR\b/.test(line) ? { error: line.replace(/^.*?\bERR\b\s*/, '').trim() } : {};
}

// what cloudflared is run with
export const quickArgs = (port: number): string[] => ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
