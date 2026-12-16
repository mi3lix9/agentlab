// Every task says who started it, how, and who approved it: the hub's audit (publish.card).
import {
  fresh,
  receive,
  ROUTE,
  setSettings,
  slack,
  t3Quiet,
  taskAt,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import * as inbox from '#backend/src/features/cases/utils/inbox.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { publish, routing } from '#backend/src/features/companions/index.ts';
import { key, state, tasking as tasks } from '#backend/src/features/tasks/index.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  t3Quiet();
  projects.useProfiles(() => new Map());
  if (slack) spyOn(slack, 'threadMessages').mockResolvedValue([]);
});
afterEach(() => {
  projects.useProfiles(null);
  mock.restore();
});

function auditOf(ch: string, ts: string): [string, string, string] {
  const c = publish.card(key(ch, ts), taskAt(ch, ts));
  return [c.startedBy, c.via, c.approvedBy];
}

test("the owner's own tasks are theirs", async () => {
  await tasks.start('D_OWNER', '10.1', '10.1', 'check the queue');
  await tasks.start('C_RANDOM', '11.1', '11.1', '<@BCOMPANION> fix it');
  expect(auditOf('D_OWNER', '10.1')).toEqual(['', 'in a DM', '']);
  expect(auditOf('C_RANDOM', '11.1')).toEqual(['', 'in #random', '']); // the fake names its channels
});

test('a colleague with access is named', async () => {
  setSettings({ access: ['U_ALEX'] });
  await receive(
    routing.route,
    { channel: 'C_RANDOM', ts: '12.1', user: 'U_ALEX', text: '<@BCOMPANION> make the logo bigger' },
    true,
  );
  expect(auditOf('C_RANDOM', '12.1')).toEqual(['Alex', 'in #random', '']); // C1: the bot is not in it here
  expect(publish.card(key('C_RANDOM', '12.1'), taskAt('C_RANDOM', '12.1')).requester).toBe('Alex');
});

test('an approved request names who asked, where, and who approved', async () => {
  setSettings({ requests_channel: 'C_TECH' }); // a channel the bot is in (the fake's C_REQ is not)
  delete state.inbox;
  await receive(
    routing.route,
    { channel: 'C_TECH', ts: '13.1', user: 'U_ALEX', text: '<@BCOMPANION> rename the report' },
    true,
  );
  await inbox.decide(key('C_TECH', '13.1'), true);
  expect(auditOf('C_TECH', '13.1')).toEqual(['Alex', 'in the requests channel #ask-tech', 'Sam']);
});

test('an errand is for the colleague and started by whoever triggered it', async () => {
  spyOn(t3, 'startThread').mockResolvedValue(['T_E', '']);
  const p = { ch: 'C1', ts: '14.1', thread_ts: null, user: 'U_ALEX', im: false, texts: ['the invoices'] };
  await errands.track({ ...p, tagged: true } as never, 'D_OWNER', '14.2', 'T_E', 'Alex: invoices', 'f', '', ROUTE);
  await errands.track(p as never, 'D_OWNER', '14.3', 'T_E', 'Alex: invoices', 'f', '', ROUTE);
  const tagged = publish.card('a', taskAt('D_OWNER', '14.2'));
  const noticed = publish.card('b', taskAt('D_OWNER', '14.3'));
  expect([tagged.kind, tagged.requester, tagged.startedBy, tagged.via]).toEqual([
    'errand',
    'Alex',
    '',
    'by your tag on their message',
  ]);
  expect([noticed.startedBy, noticed.via]).toEqual(['Alex', 'noticed in team mode']);
});
