import { expect, test } from 'bun:test';
import {
  TRIAGE_UNKNOWN,
  VACATION_AUTO_MAX_CHARS,
  VACATION_BATCH_MAX_MS,
  VACATION_GREETING_MAX_MS,
  VACATION_GREETING_WAIT_MS,
  VACATION_SETTLE_MS,
  awayText,
  batchReady,
  greetingOnly,
  holdingText,
  inPlaces,
  parseCheck,
  parseTriage,
  scopeOf,
  textProblems,
  vacationOf,
  waitingText,
} from '#packages/core/src/vacation-rules.ts';

test('the check is clean, fix, owner or unsure, read from the JSON in its words', () => {
  expect(parseCheck('{"verdict": "clean", "why": "plain"}')).toEqual({ verdict: 'clean', why: 'plain' });
  expect(parseCheck('Sure thing:\n```json\n{"verdict":"owner","why":"it grants access"}\n```')).toEqual({
    verdict: 'owner',
    why: 'it grants access',
  });
  expect(parseCheck('{"verdict":"fix","why":"attach the screenshots or stop mentioning them"}')).toEqual({
    verdict: 'fix',
    why: 'attach the screenshots or stop mentioning them',
  });
  expect(parseCheck('{"verdict":"unsure"}')).toEqual({ verdict: 'unsure', why: '' });
});

test('no usable check: words only, broken JSON, an unknown verdict, the old verdict words', () => {
  expect(parseCheck('Looks fine to me')).toBeNull();
  expect(parseCheck('{"verdict": "clean"')).toBeNull();
  expect(parseCheck('{"verdict": "send it"}')).toBeNull();
  expect(parseCheck('{"verdict": "approve"}')).toBeNull();
  expect(parseCheck('{"verdict": "flag"}')).toBeNull();
  expect(parseCheck('{"verdict": "redo"}')).toBeNull();
  expect(parseCheck('[1]')).toBeNull();
});

test('the holding reply says the person is away and that it was passed to them', () => {
  expect(holdingText('Sam Rivers', 'Dec 20')).toBe(
    "Sam is away until Dec 20. I've passed this to them and they'll get back to you.",
  );
  expect(holdingText('Sam Rivers', '')).toBe("Sam is away. I've passed this to them and they'll get back to you.");
});

test('the waiting reply says a reply is on its way and nothing of the matter', () => {
  expect(waitingText('Sam Rivers', 'Dec 20')).toBe(
    'Sam is away until Dec 20. A reply is on its way and may take a little longer than usual.',
  );
});

test('a conversation is ready ten seconds after its last message, and never later than 45 after its first', () => {
  const t0 = 1_000_000;
  expect(VACATION_SETTLE_MS).toBe(10_000);
  expect(VACATION_BATCH_MAX_MS).toBe(45_000);
  expect(batchReady(t0, t0, t0 + VACATION_SETTLE_MS - 1)).toBe(false);
  expect(batchReady(t0, t0, t0 + VACATION_SETTLE_MS)).toBe(true);
  // messages keep arriving every eight seconds: it waits, until the most it may
  expect(batchReady(t0, t0 + 8_000, t0 + 16_000)).toBe(false);
  expect(batchReady(t0, t0 + 40_000, t0 + 44_000)).toBe(false);
  expect(batchReady(t0, t0 + 44_000, t0 + VACATION_BATCH_MAX_MS)).toBe(true);
});

test('a batch that only greets waits 90 seconds after its last message, and never past five minutes from its first', () => {
  const t0 = 1_000_000;
  expect(batchReady(t0, t0, t0 + VACATION_SETTLE_MS, true)).toBe(false);
  expect(batchReady(t0, t0, t0 + VACATION_BATCH_MAX_MS, true)).toBe(false);
  expect(batchReady(t0, t0, t0 + VACATION_GREETING_WAIT_MS - 1, true)).toBe(false);
  expect(batchReady(t0, t0, t0 + VACATION_GREETING_WAIT_MS, true)).toBe(true);
  expect(batchReady(t0, t0 + 60_000, t0 + 60_000 + VACATION_GREETING_WAIT_MS - 1, true)).toBe(false);
  expect(batchReady(t0, t0 + 200_000, t0 + VACATION_GREETING_MAX_MS, true)).toBe(true);
});

test('only a greeting, the persons first name or both asks nothing yet', () => {
  for (const text of ['Sam', 'sam!', 'hi', 'Hello 👋', 'salam', 'Assalamu alaikum', 'hey Sam', 'Hi Sam,', 'you there?'])
    expect(greetingOnly([text], 'Sam')).toBe(true);
  for (const text of ['are you around?', 'ping!!', '👋', '<@U_OWNER> hi'])
    expect(greetingOnly([text], 'Sam')).toBe(true);
  expect(greetingOnly(['Sam', 'hi', 'u there?'], 'Sam')).toBe(true);
});

test('a message that asks anything, or is empty, is more than a greeting', () => {
  expect(greetingOnly([], 'Sam')).toBe(false);
  expect(greetingOnly(['   '], 'Sam')).toBe(false);
  expect(greetingOnly(['hi Sam can you review my PR'], 'Sam')).toBe(false);
  expect(greetingOnly(['Sam', 'can you check the deploy?'], 'Sam')).toBe(false);
  expect(greetingOnly(['hello Alex'], 'Sam')).toBe(false);
  expect(greetingOnly(['hi hi hi hi hi hi'], 'Sam')).toBe(false);
  expect(greetingOnly(['Sam'], '')).toBe(false);
});

test('the code refuses a long reply and a pointer to another conversation, whatever the check said', () => {
  expect(textProblems('Back Monday.')).toEqual([]);
  expect(textProblems('x'.repeat(VACATION_AUTO_MAX_CHARS + 1))).toEqual(['it is long']);
  expect(textProblems('see <#C0123ABC|secret>')).toEqual(['it points at another conversation']);
  expect(textProblems('https://acme.slack.com/archives/C1/p1')).toEqual(['it points at another conversation']);
});

test('a message to the companion itself is in scope in every kind of chat, and in every place', () => {
  const base = { user: 'U_SAM', owner: 'U_OWNER', text: 'hi', bot: false, subtype: '', inThread: false, toBot: true };
  for (const channelType of ['im', 'mpim', 'channel', 'group']) expect(scopeOf({ ...base, channelType })).toBe('bot');
  expect(scopeOf({ ...base, channelType: 'app_home' })).toBeNull();
  // never a bot, the person, or an edit
  expect(scopeOf({ ...base, channelType: 'im', bot: true })).toBeNull();
  expect(scopeOf({ ...base, channelType: 'im', user: 'U_OWNER' })).toBeNull();
  expect(scopeOf({ ...base, channelType: 'im', subtype: 'message_changed' })).toBeNull();
  const off = vacationOf(true, null, '', ['C_ANY', 'dms']);
  expect(inPlaces(off, 'bot', 'C_ANY')).toBe(true);
  expect(inPlaces(off, 'mention', 'C_ANY')).toBe(false);
});

test('the first look: trivial or not, and anything unclear is the full process', () => {
  expect(parseTriage('{"trivial": true, "why": "a greeting"}')).toEqual({ trivial: true, why: 'a greeting' });
  expect(parseTriage('Sure:\n{"trivial": false}')).toEqual({ trivial: false, why: '' });
  expect(parseTriage('{"trivial": "yes"}')).toBeNull();
  expect(parseTriage('probably trivial')).toBeNull();
  expect(TRIAGE_UNKNOWN.trivial).toBe(false);
});

test('the reply to a trivial message is a template: the person is away, then their own note', () => {
  expect(awayText('Sam Rivers', 'Dec 20', 'Urgent things go to Jo.')).toBe(
    'Sam is away until Dec 20 and will see this when back. Urgent things go to Jo.',
  );
  expect(awayText('Sam Rivers', '', '')).toBe('Sam is away and will see this when back.');
});
