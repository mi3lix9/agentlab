import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit, Layer, Scope } from 'effect';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { Runner } from '#backend/src/core/runner.ts';
import * as codeservice from '#backend/src/features/connectors/utils/codeservice.ts';
import type { Spec } from '#backend/src/features/connectors/utils/codeservice.ts';
import {
  ConnectorsCodeserviceService,
  type CodeConnector,
} from '#backend/src/features/connectors/codeservice.service.ts';
import * as connectors from '#backend/src/features/connectors/utils/connectors.ts';
import { dig, testCtx } from '#tests/support/accounts/agent.ts';

// A connector: reads and changes a script may make (one paged in later), and three that need the owner's OK.
const FAKE = `
const TOOLS = [
  { name: 'list_issues', inputSchema: { type: 'object' } },
  { name: 'update_issue', inputSchema: { type: 'object' } },
  { name: 'merge_pull_request', inputSchema: { type: 'object' } },
  { name: 'get_comment', inputSchema: { type: 'object' } },
  { name: 'add_comment', inputSchema: { type: 'object' } },
  { name: 'wipe', annotations: { destructiveHint: true }, inputSchema: { type: 'object' } },
];
const LATER = [{ name: 'searchDocs', inputSchema: { type: 'object' } }];
let buffered = '';
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk);
  let nl;
  while ((nl = buffered.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffered.slice(0, nl));
    buffered = buffered.slice(nl + 1);
    if (msg.id === undefined) continue;
    const p = msg.params ?? {};
    let r = {};
    if (msg.method === 'initialize') r = { protocolVersion: p.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
    else if (msg.method === 'tools/list') r = p.cursor ? { tools: LATER } : { tools: TOOLS, nextCursor: 'two' };
    else if (msg.method === 'tools/call') r = { content: [{ type: 'text', text: 'called ' + p.name }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: r }) + '\\n');
  }
}
`;

const run = <A>(effect: Effect.Effect<A>): Promise<A> => Effect.runPromise(effect);
const service = await Effect.runPromise(
  ConnectorsCodeserviceService.use((made) => Effect.succeed(made)).pipe(
    Effect.provide(ConnectorsCodeserviceService.layer),
    Effect.provide(Layer.mergeAll(AgentCtx.layer(testCtx()), Runner.layer(Effect))),
  ),
);
let scope = Effect.runSync(Scope.make());
const dirs: string[] = [];
afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void)); // stops every connector the test made
  scope = Effect.runSync(Scope.make());
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cm-')); // unix socket paths are short
  dirs.push(dir);
  return dir;
}

function connectorOf(dir: string, key: string, spec: Spec): Promise<CodeConnector> {
  return run(service.connector(dir, key, spec).pipe(Scope.provide(scope)));
}

function fake(): Promise<CodeConnector> {
  const dir = folder();
  const script = join(dir, 'fake.ts');
  writeFileSync(script, FAKE);
  return connectorOf(dir, 'fake', { command: [process.execPath, script], env: {} });
}

// Each message over the connector's socket, as pctx's nc sends it; the answers to those with an id.
function ask(path: string, ...msgs: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    let got = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      got += chunk;
    });
    sock.on('end', () => {
      resolve(
        got
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .sort((a, b) => Number(a['id']) - Number(b['id'])),
      );
    });
    sock.on('error', reject);
    sock.on('connect', () => {
      for (const msg of msgs) sock.write(`${JSON.stringify(msg)}\n`);
      sock.end();
    });
  });
}

describe('what needs the owner', () => {
  const cases: [{ name: string; annotations?: Record<string, unknown> }, boolean][] = [
    // what a script may do: read, and change things for the task
    [{ name: 'list_issues' }, false],
    [{ name: 'notion-search' }, false],
    [{ name: 'create_issue' }, false],
    [{ name: 'update_issue' }, false],
    [{ name: 'add_labels' }, false],
    [{ name: 'create_pull_request' }, false],
    [{ name: 'get_comment' }, false], // a reading word: it only reads
    [{ name: 'list_messages' }, false],
    // what needs the owner's OK
    [{ name: 'merge_pull_request' }, true],
    [{ name: 'delete_issue' }, true],
    [{ name: 'remove_member' }, true],
    [{ name: 'close_issue' }, true],
    [{ name: 'add_comment_to_issue' }, true],
    [{ name: 'createComment' }, true],
    [{ name: 'slack_send_message' }, true],
    [{ name: 'invite_user' }, true],
    [{ name: 'deploy_project' }, true],
    [{ name: 'create_refund' }, true],
    [{ name: 'anything', annotations: { destructiveHint: true } }, true],
    [{ name: 'post_summary', annotations: { readOnlyHint: true } }, false], // the connector says it only reads
  ];
  test.each(cases)('%p -> %p', (tool, expected) => {
    expect(codeservice.needsOwner(tool)).toBe(expected);
  });
});

describe('code mode service', () => {
  test('each connector runs through mcp-remote, and only once it can answer', async () => {
    const ctx = testCtx();
    await connectors.addShared(ctx, 'linear', connectors.CATALOG['linear']?.url ?? '');
    await connectors.addShared(ctx, 'my-tracker', 'https://mcp.example.com/mcp');
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, 'Bearer t0k', '@me');
    // my-tracker is signed in (mcp-remote keeps its tokens under ~/.mcp-auth)
    expect(connectors.signedIn(ctx, 'my-tracker')).toBe(false);
    const auth = join(ctx.paths.mcpAuth, 'mcp-remote-0.1.37');
    const hash = createHash('md5').update('https://mcp.example.com/mcp').digest('hex');
    mkdirSync(auth, { recursive: true });
    writeFileSync(join(auth, `${hash}_tokens.json`), '{"access_token":"x"}');
    expect(codeservice.specs(ctx)).toEqual({
      github: {
        command: [ctx.paths.mcpRemote, connectors.GITHUB_MCP, '--header', 'Authorization:${CODE_MODE_AUTH}'],
        env: { CODE_MODE_AUTH: 'Bearer t0k' },
      },
      my_tracker: { command: [ctx.paths.mcpRemote, 'https://mcp.example.com/mcp'], env: {} },
    });
  });

  test("pctx gets every tool but those that need the owner's OK", async () => {
    const c = await fake();
    const offered = ['list_issues', 'update_issue', 'get_comment', 'searchDocs'];
    expect(await run(c.start())).toBe(true);
    const now = await run(c.state);
    expect(now.up).toBe(true);
    expect(now.tools.map((t) => t.name)).toEqual(offered);
    const [init, listed, read, change, merge] = await ask(
      c.socket,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_issues', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'update_issue', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'merge_pull_request' } },
    );
    expect(dig(init, 'result', 'serverInfo')).toEqual({ name: 'fake', version: '1' }); // pctx needs a version
    expect((dig(listed, 'result', 'tools') as { name: string }[]).map((t) => t.name)).toEqual(offered);
    expect(dig(read, 'result', 'content', 0, 'text')).toBe('called list_issues');
    expect(dig(change, 'result', 'content', 0, 'text')).toBe('called update_issue');
    expect(dig(merge, 'result', 'isError')).toBe(true);
    expect(dig(merge, 'result', 'content', 0, 'text')).toContain('ask your owner first');
  });

  test('one copy serves every session', async () => {
    const c = await fake();
    await run(c.start());
    const { pid } = await run(c.state);
    for (const id of [1, 2]) {
      const [answer] = await ask(c.socket, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'list_issues' },
      });
      expect(dig(answer, 'result', 'content', 0, 'text')).toBe('called list_issues');
    }
    expect((await run(c.state)).pid).toBe(pid);
  });

  test('a connector that fails or hangs is left out, with why', async () => {
    const broken = await connectorOf(folder(), 'broken', {
      command: [process.execPath, '-e', 'process.exit(1)'],
      env: {},
    });
    expect(await run(broken.start(5000))).toBe(false);
    const failed = await run(broken.state);
    expect(failed.up).toBe(false);
    expect(failed.error).not.toBe('');
    const hung = await connectorOf(folder(), 'hung', {
      command: [process.execPath, '-e', 'await Bun.sleep(30000)'],
      env: {},
    });
    expect(await run(hung.start(500))).toBe(false);
    const waited = await run(hung.state);
    expect(waited.error).toContain('no answer to initialize');
    expect(waited.pid).toBeUndefined();
  });

  test('pctx offers the connectors that answered and names the rest', async () => {
    const c = await fake();
    await run(c.start());
    const config = codeservice.pctxConfig([c], ['sentry', 'broken']);
    expect(config.servers).toEqual([{ name: 'fake', command: 'nc', args: ['-NU', c.socket] }]);
    expect(config.description.endsWith('Not available right now (use their direct tools): broken, sentry.')).toBe(true);
    expect(codeservice.pctxConfig([c], []).description).not.toContain('Not available');
  });
});
