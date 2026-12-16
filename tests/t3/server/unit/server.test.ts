// T3's server as its supervisord runs it: restarted, and whether it answers on its port.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { Exec, ExecOptions } from '#packages/t3/src/cli.ts';
import { restart, up } from '#packages/t3/src/server.ts';

describe('the restart', () => {
  test("supervisord restarts T3's program with the agent's conf", async () => {
    const ran: { argv: string[]; opts: ExecOptions | undefined }[] = [];
    const exec = (argv: string[], opts?: ExecOptions): Promise<Exec> => {
      ran.push({ argv, opts });
      return Promise.resolve({ code: 0, stdout: 't3: stopped\nt3: started', stderr: '' });
    };
    await Effect.runPromise(restart(exec, '/etc/supervisord.conf'));
    expect(ran.map((r) => r.argv)).toEqual([['supervisorctl', '-c', '/etc/supervisord.conf', 'restart', 't3']]);
  });

  test('a restart supervisord refuses is T3Refused, in its words', async () => {
    const exec = (): Promise<Exec> => Promise.resolve({ code: 7, stdout: '', stderr: 'no such process' });
    const why = await Effect.runPromise(restart(exec, 'c').pipe(Effect.flip));
    expect([why._tag, why.why]).toEqual(['T3Refused', 'supervisord did not restart T3: no such process']);
  });
});

describe('the health check', () => {
  test('T3 is up when its page answers, and down when it fails or does not answer', async () => {
    const answer = (status: number) => (() => Promise.resolve(new Response('', { status }))) as unknown as typeof fetch;
    const refused = (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;
    expect(await Effect.runPromise(up('http://t3', { fetch: answer(200) }))).toBe(true);
    expect(await Effect.runPromise(up('http://t3', { fetch: answer(502) }))).toBe(false);
    expect(await Effect.runPromise(up('http://t3', { fetch: refused }))).toBe(false);
  });
});
