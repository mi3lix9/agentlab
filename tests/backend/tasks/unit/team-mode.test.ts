import { OWNER, bot, fresh, receive, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { settled, state } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import '#tests/backend/support/companion/helpers-decisions.ts';

let started: (string | undefined)[] = [];

beforeEach(async () => {
  mock.restore();
  await fresh();
  delete state.pending_requests;
  requests.known.clear();
  setSettings({ mode: 'team' });
  started = [];
  spyOn(errands, 'start').mockImplementation((_p, what) => {
    started.push(what);
    return Promise.resolve();
  });
});

async function ask(verdict: { ok: boolean; text: string; error: string }, ts = '200.1'): Promise<void> {
  spyOn(t3, 'triage').mockResolvedValue(verdict);
  await receive(routing.route, { channel: 'C2', ts, user: 'U_ALEX', text: `<@${OWNER}> can you help?` }, false);
  for (const p of Object.values(requests.pending())) p.last = 0; // skip REQ_SETTLE
  requests.pendingTick();
  await settled();
}

const said = (verdict: object) => ({ ok: true, text: JSON.stringify(verdict), error: '' });

test('a clear small request starts an errand', async () => {
  await ask(said({ kind: 'errand', what: 'send the invoices' }));
  expect(started).toEqual(['send the invoices']);
});

test('real work gets a heads-up in the owners dm', async () => {
  await ask(said({ kind: 'task', what: 'fix the dashboard' }));
  expect(started).toEqual([]);
  expect(bot.messages.some((m) => String(m['text']).includes('asked you') && m.channel === 'D_OWNER')).toBe(true);
});

test('small talk is ignored', async () => {
  await ask(said({ kind: 'nothing', what: 'thanks' }));
  expect(started).toEqual([]);
  expect(bot.messages).toEqual([]);
});

test('broken triage tells the owner instead of dropping it', async () => {
  await ask({ ok: false, text: '', error: 'down' });
  expect(bot.text()).toContain("Couldn't check");
});

test('the owners own bare tag still runs as an errand', async () => {
  const tagged: string[] = [];
  spyOn(requests, 'ownerTagged').mockImplementation((ev) => {
    tagged.push(String(ev['ts']));
    return Promise.resolve();
  });
  await receive(
    routing.route,
    { channel: 'C1', thread_ts: '100.1', ts: '300.1', user: OWNER, text: '<@BCOMPANION>' },
    true,
  );
  expect(tagged).toEqual(['300.1']);
});
