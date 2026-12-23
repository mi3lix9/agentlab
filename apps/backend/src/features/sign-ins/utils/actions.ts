// The hub's Accounts page buttons: each action names a sign-in, a connector, a switch (code mode, claude.ai connectors,
// the code index) or a pool account.
import { codeindex } from '@/features/code-index/index.ts';
import { claudeai, codemode, connectors } from '@/features/connectors/index.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { UnknownAction } from '@/features/sign-ins/errors.ts';
import { openCallback } from './callback.ts';
import * as pool from './pool.ts';
import * as signin from './signin.ts';

// '' when done, or a message to show; an action or target the page does not have throws UnknownAction.
export async function act(ctx: Ctx, signIns: signin.SignIns, body: Record<string, unknown>): Promise<string> {
  const action = typeof body['action'] === 'string' ? body['action'] : '';
  const target = typeof body['p'] === 'string' ? body['p'] : '';
  const text = (key: string) => {
    const v = body[key];
    return (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').trim();
  };
  if (action === 'code-mode') return codemode.turn(ctx, Boolean(body['on']));
  if (action === 'claudeai-connectors') return claudeai.turn(ctx, Boolean(body['on']));
  if (action === 'code-index') return codeindex.turn(ctx, Boolean(body['on']));
  if (action === 'token' && target === 'github') return signin.saveGithubToken(ctx, signIns, text('token'));
  try {
    if (action.startsWith('pool-')) return await pool.act(ctx, action, target, text);
    // the shared sign-in steps send plain send / stop / key for a pool sign-in too
    if (Object.hasOwn(pool.FLOWS, target)) return await pool.act(ctx, `pool-${action}`, target, text);
  } catch (error) {
    if (error instanceof pool.Refused) throw new UnknownAction({ message: error.message });
    throw error;
  }
  if (action.startsWith('mcp-')) return connectorAction(ctx, action, target, text);
  return signinAction(ctx, signIns, action, target, text);
}

async function connectorAction(ctx: Ctx, action: string, name: string, text: (key: string) => string): Promise<string> {
  if (action === 'mcp-custom') {
    return connectors.addCustom(ctx, text('name').toLowerCase(), text('url'), text('token'));
  }
  if (action === 'mcp-add') {
    const entry = Object.hasOwn(connectors.CATALOG, name) ? connectors.CATALOG[name] : undefined;
    if (!entry) throw new UnknownAction({ message: 'Unknown connector.' });
    const added = await connectors.addShared(ctx, name, entry.url);
    if (!added.ok) return `Could not add ${entry.name}: ${added.out.slice(0, 200)}`;
    await connectors.startLogin(ctx, name);
    return '';
  }
  const servers = connectors.servers(ctx);
  if (!Object.hasOwn(servers, name) || !servers[name]?.added)
    throw new UnknownAction({ message: 'Unknown connector.' });
  if (action === 'mcp-login') await connectors.startLogin(ctx, name);
  else if (action === 'mcp-send') {
    if (!connectors.LOCAL_CALLBACK.test(text('text'))) {
      return 'Paste the whole address the browser landed on (it starts with localhost: or 127.0.0.1:).';
    }
    await openCallback(ctx, text('text'));
  } else if (action === 'mcp-stop') await ctx.logins.stop(connectors.flowOf(name));
  else if (action === 'mcp-remove') await connectors.remove(ctx, name);
  else throw new UnknownAction({ message: 'Unknown action.' });
  return '';
}

async function signinAction(
  ctx: Ctx,
  signIns: signin.SignIns,
  action: string,
  flow: string,
  text: (key: string) => string,
): Promise<string> {
  if (!Object.hasOwn(signin.FLOWS, flow)) throw new UnknownAction({ message: 'Unknown sign-in.' });
  if (action === 'start') await signin.start(ctx, flow, text('how') || 'default');
  else if (action === 'send') await signin.send(ctx, flow, text('text'));
  else if (action === 'key') await signin.key(ctx, flow, text('key'));
  else if (action === 'stop') await ctx.logins.stop(flow);
  else if (action === 'logout') await signin.logout(ctx, signIns, flow);
  else throw new UnknownAction({ message: 'Unknown action.' });
  return '';
}
