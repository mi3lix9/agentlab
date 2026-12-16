// T3's orchestration socket as the client speaks it: one command, its result, and how a socket that fails ends.
import { afterEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { dispatchCommand } from '#packages/t3/src/cli.ts';

type Reply = (ws: Bun.ServerWebSocket<unknown>, msg: { id: string }) => void;

const servers: Bun.Server<unknown>[] = [];

function socket(reply: Reply, onClose?: () => void): string {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 400 })),
    websocket: {
      message: (ws, data) => {
        reply(ws, JSON.parse(String(data)) as { id: string });
      },
      close: () => onClose?.(),
    },
  });
  servers.push(server);
  return `ws://127.0.0.1:${server.port}/ws`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop(true)));
});

describe('dispatchCommand', () => {
  test('answers with the value the command succeeded with', async () => {
    const url = socket((ws, msg) => {
      ws.send(JSON.stringify({ _tag: 'Exit', requestId: msg.id, exit: { _tag: 'Success', value: { ok: 1 } } }));
    });
    expect(await Effect.runPromise(dispatchCommand(url, 't0k', { type: 'x' }))).toEqual({ ok: 1 });
  });

  test("fails with T3's own reason when it refuses", async () => {
    const url = socket((ws, msg) => {
      const error = { message: 'Failed to dispatch', detail: 'no such chat' };
      ws.send(
        JSON.stringify({
          _tag: 'Exit',
          requestId: msg.id,
          exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error }] },
        }),
      );
    });
    const failed = await Effect.runPromise(Effect.flip(dispatchCommand(url, 't0k', { type: 'x' })));
    expect(failed.message).toBe('no such chat');
  });

  test('fails when T3 closes the connection without answering', async () => {
    const url = socket((ws) => {
      ws.close(1011, 'going down');
    });
    const failed = await Effect.runPromise(Effect.flip(dispatchCommand(url, 't0k', { type: 'x' })));
    expect(failed.message).toBe('T3 closed the connection (going down)');
  });

  test('fails when T3 does not answer in time, and drops the connection', async () => {
    let closed!: () => void;
    const dropped = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const url = socket(
      () => undefined,
      () => {
        closed();
      },
    );
    const failed = await Effect.runPromise(Effect.flip(dispatchCommand(url, 't0k', { type: 'x' }, 100)));
    expect(failed.message).toBe('T3 did not answer in time');
    await dropped;
  });
});
