import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_DIGEST_TIME,
  PLACE_DMS,
  SCOPE_WORDS,
  VACATION_MARKER,
  backOnFrom,
  dayWord,
  digestDue,
  digestTimeOf,
  digestTimePassed,
  exclusionsFrom,
  firstName,
  hasMarker,
  inPlaces,
  isDay,
  isTime,
  markerLine,
  marked,
  scopeOf,
  startOfDay,
  untilOf,
  vacationActive,
  vacationOf,
  type Seen,
} from '#packages/core/src/vacation-rules.ts';

const OWNER = 'U_OWNER';
const seen = (over: Partial<Seen>): Seen => ({
  channelType: 'im',
  user: 'U_SAM',
  owner: OWNER,
  text: 'hello',
  bot: false,
  subtype: '',
  inThread: false,
  ...over,
});

describe('which messages are in scope', () => {
  test('a direct message, a group message and a channel mention are', () => {
    expect(scopeOf(seen({}))).toBe('dm');
    expect(scopeOf(seen({ channelType: 'mpim' }))).toBe('group');
    expect(scopeOf(seen({ channelType: 'channel', text: `<@${OWNER}> can you look?` }))).toBe('mention');
    expect(scopeOf(seen({ channelType: 'group', text: `ping <@${OWNER}>` }))).toBe('mention');
  });

  test('a thread reply that names nobody else, in a thread the person is in, is', () => {
    expect(scopeOf(seen({ channelType: 'channel', text: 'and the second one?', inThread: true }))).toBe('thread');
  });

  test('a thread reply that names somebody else, or in a thread the person is not in, is not', () => {
    expect(scopeOf(seen({ channelType: 'channel', text: '<@U_JO> and the second one?', inThread: true }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: 'and the second one?', inThread: false }))).toBeNull();
  });

  test('a plain channel message, and one that only hit @channel or @here, is not', () => {
    expect(scopeOf(seen({ channelType: 'channel', text: 'lunch?' }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: '<!channel> deploy at five' }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: '<!here> standup' }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: '<!everyone> hi', inThread: true }))).toBe('thread');
  });

  test('a top-level post in a team channel is a post to the team, whether or not it names anyone', () => {
    const post = (over: Partial<Seen>) => seen({ channelType: 'channel', teamPost: true, ...over });
    expect(scopeOf(post({ text: 'Hi team, could you update these records?' }))).toBe('team');
    expect(scopeOf(post({ text: '<@U_JO> could you look at this?' }))).toBe('team');
    expect(scopeOf(post({ channelType: 'group', text: 'any news?' }))).toBe('team');
    expect(scopeOf(post({ text: '<!channel> deploy at five' }))).toBe('team');
  });

  test('a post that names the person is a mention, whatever the channel', () => {
    expect(scopeOf(seen({ channelType: 'channel', teamPost: true, text: `<@${OWNER}> can you look?` }))).toBe(
      'mention',
    );
  });

  test('a post outside a team channel, and a reply in a thread, follow the usual rules', () => {
    expect(scopeOf(seen({ channelType: 'channel', teamPost: false, text: 'Hi team, anyone?' }))).toBeNull();
    // the caller sets teamPost only for a top-level post: a thread reply is the person's thread, or not in scope
    expect(scopeOf(seen({ channelType: 'channel', text: 'and the second one?', inThread: true }))).toBe('thread');
    expect(scopeOf(seen({ channelType: 'channel', text: 'Hi team', inThread: false }))).toBeNull();
  });

  test('a team post from a bot, from the person, an edit or a direct message is not one', () => {
    const post = (over: Partial<Seen>) => seen({ channelType: 'channel', teamPost: true, ...over });
    expect(scopeOf(post({ bot: true }))).toBeNull();
    expect(scopeOf(post({ user: OWNER }))).toBeNull();
    expect(scopeOf(post({ subtype: 'message_changed' }))).toBeNull();
    expect(scopeOf(seen({ teamPost: true }))).toBe('dm');
  });

  test('a bot, the person themselves and edits or service messages are not', () => {
    expect(scopeOf(seen({ bot: true }))).toBeNull();
    expect(scopeOf(seen({ user: OWNER }))).toBeNull();
    expect(scopeOf(seen({ user: '' }))).toBeNull();
    expect(scopeOf(seen({ subtype: 'message_changed' }))).toBeNull();
    expect(scopeOf(seen({ subtype: 'channel_join' }))).toBeNull();
    expect(scopeOf(seen({ subtype: 'file_share' }))).toBe('dm');
  });

  test('a conversation kind it does not know is not', () => {
    expect(scopeOf(seen({ channelType: 'app_home' }))).toBeNull();
  });
});

describe('the places the person turned off', () => {
  test('everything is on until turned off, a channel it joins later included', () => {
    const v = vacationOf(true, null, '');
    expect(v.off).toEqual([]);
    expect(inPlaces(v, 'dm', 'D1')).toBe(true);
    expect(inPlaces(v, 'group', 'G1')).toBe(true);
    expect(inPlaces(v, 'mention', 'C_JOINED_LATER')).toBe(true);
    expect(inPlaces(v, 'thread', 'C_JOINED_LATER')).toBe(true);
  });

  test('a post to the team is on in its channel unless the person turned that channel off', () => {
    const v = vacationOf(true, null, '', ['C_OFF'], 'UTC', ['C_OFF', 'C_TEAM']);
    expect(inPlaces(v, 'team', 'C_TEAM')).toBe(true);
    expect(inPlaces(v, 'team', 'C_OFF')).toBe(false);
    expect(inPlaces(vacationOf(true, null, '', [PLACE_DMS]), 'team', 'C_TEAM')).toBe(true);
  });

  test('the team channels are the ids saved, text only', () => {
    expect(vacationOf(true, null, '').channels).toEqual([]);
    expect(vacationOf(true, null, '', [], 'UTC', ['C1', 3, '', 'C2']).channels).toEqual(['C1', 'C2']);
    expect(vacationOf(true, null, '', [], 'UTC', 'C1').channels).toEqual([]);
  });

  test('a post to the team is called one, in the activity list', () => {
    expect(SCOPE_WORDS.team).toBe('a post to the team');
  });

  test('direct and group messages are one choice', () => {
    const v = vacationOf(true, null, '', [PLACE_DMS]);
    expect(inPlaces(v, 'dm', 'D1')).toBe(false);
    expect(inPlaces(v, 'group', 'G1')).toBe(false);
    expect(inPlaces(v, 'mention', 'C1')).toBe(true);
  });

  test('a channel turned off is quiet, the others are not', () => {
    const v = vacationOf(true, null, '', ['C_OFF']);
    expect(inPlaces(v, 'mention', 'C_OFF')).toBe(false);
    expect(inPlaces(v, 'thread', 'C_OFF')).toBe(false);
    expect(inPlaces(v, 'mention', 'C_OTHER')).toBe(true);
    expect(inPlaces(v, 'dm', 'D1')).toBe(true);
  });

  test('an earlier allow-list comes to the places it left out: direct messages unless it had them, the channels the companion is in that it lacked', () => {
    expect(exclusionsFrom([PLACE_DMS, 'C_A'], ['C_A', 'C_B', 'C_C'])).toEqual(['C_B', 'C_C']);
    expect(exclusionsFrom(['C_A'], ['C_A', 'C_B'])).toEqual([PLACE_DMS, 'C_B']);
    expect(exclusionsFrom([PLACE_DMS], [])).toEqual([]);
    // a channel it was allowed in that the companion has left is not an exclusion, and one joined later is not either
    expect(exclusionsFrom([PLACE_DMS, 'C_GONE'], ['C_A'])).toEqual(['C_A']);
    const upgraded = vacationOf(true, null, '', exclusionsFrom([PLACE_DMS, 'C_A'], ['C_A', 'C_B']));
    expect(inPlaces(upgraded, 'mention', 'C_A')).toBe(true);
    expect(inPlaces(upgraded, 'mention', 'C_B')).toBe(false);
    expect(inPlaces(upgraded, 'mention', 'C_NEW')).toBe(true);
  });
});

describe('the marker', () => {
  test('every reply starts with whose behalf it is written on, by first name', () => {
    expect(markerLine('Radwan Albahrani')).toBe(`${VACATION_MARKER} On Radwan's behalf while they're away:`);
    expect(firstName('  Sam   Lee ')).toBe('Sam');
    const text = marked('Sam Lee', '  Back Monday.  ');
    expect(text).toBe(`${VACATION_MARKER} On Sam's behalf while they're away:\nBack Monday.`);
    expect(hasMarker(text)).toBe(true);
    expect(hasMarker('Back Monday.')).toBe(false);
  });
});

describe('when it is on', () => {
  test('off by default, and a switch that is not exactly true is off', () => {
    expect(vacationOf(undefined, null, '').on).toBe(false);
    expect(vacationOf('true', null, '').on).toBe(false);
    expect(vacationActive(vacationOf(false, null, ''), 1)).toBe(false);
  });

  test('on with no end until it is turned off, with one until that moment', () => {
    expect(vacationActive(vacationOf(true, null, ''), 1_800_000_000_000)).toBe(true);
    const v = vacationOf(true, '2026-12-20T23:59:59Z', '');
    expect(vacationActive(v, Date.parse('2026-12-20T23:00:00Z'))).toBe(true);
    expect(vacationActive(v, Date.parse('2026-12-21T00:00:00Z'))).toBe(false);
  });

  test('an end date reads from an ISO time, epoch text or a number; anything else is no end', () => {
    expect(untilOf('2026-12-20T23:59:59Z')).toBe(Date.parse('2026-12-20T23:59:59Z'));
    expect(untilOf('1800000000000')).toBe(1_800_000_000_000);
    expect(untilOf(1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(untilOf('')).toBeNull();
    expect(untilOf('soon')).toBeNull();
    expect(untilOf(null)).toBeNull();
  });

  test('a saved day is the day they are back: the mode ends at 00:00 that day in their zone, not the server’s', () => {
    // 2026-12-20 starts at 2026-12-19T21:00Z in Riyadh (UTC+3), at 2026-12-20T08:00Z in Los Angeles (UTC-8)
    const riyadh = vacationOf(true, '2026-12-20', '', [], 'Asia/Riyadh');
    expect(riyadh.day).toBe('2026-12-20');
    expect(riyadh.until).toBe(Date.parse('2026-12-19T21:00:00Z'));
    expect(vacationActive(riyadh, Date.parse('2026-12-19T20:59:59Z'))).toBe(true); // one second before 00:00 local
    expect(vacationActive(riyadh, Date.parse('2026-12-19T21:00:00Z'))).toBe(false); // 00:00 local
    const la = vacationOf(true, '2026-12-20', '', [], 'America/Los_Angeles');
    expect(la.until).toBe(Date.parse('2026-12-20T08:00:00Z'));
    expect(vacationActive(la, Date.parse('2026-12-20T07:59:59Z'))).toBe(true);
    expect(vacationActive(la, Date.parse('2026-12-20T08:00:00Z'))).toBe(false);
    // the same day in UTC (an unknown zone reads as UTC)
    expect(untilOf('2026-12-20')).toBe(Date.parse('2026-12-20T00:00:00Z'));
    expect(untilOf('2026-12-20', 'not/azone')).toBe(Date.parse('2026-12-20T00:00:00Z'));
  });

  test('a day with a clock change takes the zone’s offset of that day, and a skipped midnight starts at the change', () => {
    // Berlin is UTC+1 in winter and UTC+2 in summer
    expect(untilOf('2026-07-01', 'Europe/Berlin')).toBe(Date.parse('2026-06-30T22:00:00Z'));
    expect(untilOf('2026-12-01', 'Europe/Berlin')).toBe(Date.parse('2026-11-30T23:00:00Z'));
    // Beirut's clocks skip 00:00 on 2026-03-29 (they go from 00:00 to 01:00): the day starts at the change
    expect(untilOf('2026-03-29', 'Asia/Beirut')).toBe(Date.parse('2026-03-28T22:00:00Z'));
    // New York's clocks go back at 02:00 on 2026-11-01: the day still starts at 00:00 (UTC-4)
    expect(untilOf('2026-11-01', 'America/New_York')).toBe(Date.parse('2026-11-01T04:00:00Z'));
  });

  test('a day that is no real date is no end, and an exact time keeps meaning that moment whatever the zone', () => {
    expect(untilOf('2026-02-31')).toBeNull();
    expect(untilOf('2026-13-01')).toBeNull();
    expect(vacationOf(true, '2026-12-20T23:59:59Z', '', [], 'Asia/Riyadh').day).toBe('');
    expect(untilOf('2026-12-20T23:59:59Z', 'Asia/Riyadh')).toBe(Date.parse('2026-12-20T23:59:59Z'));
  });

  test('an end of day an earlier release saved comes to the next day as the day they are back; any other moment does not', () => {
    const lastSecond = Date.parse('2026-12-20T23:59:59+03:00');
    expect(backOnFrom(lastSecond, 'Asia/Riyadh')).toBe('2026-12-21');
    expect(startOfDay('2026-12-21', 'Asia/Riyadh')).toBe(lastSecond + 1000); // it ends at the same moment
    expect(backOnFrom(Date.parse('2026-12-20T12:00:00+03:00'), 'Asia/Riyadh')).toBeNull();
    expect(backOnFrom(lastSecond, 'America/Los_Angeles')).toBeNull(); // not the last second of their day
  });

  test('the digest goes at 20:00 unless the owner picked a time, and a time that is no time is the default', () => {
    expect(DEFAULT_DIGEST_TIME).toBe('20:00');
    expect(digestTimeOf(undefined)).toBe('20:00');
    expect(digestTimeOf('')).toBe('20:00');
    expect(digestTimeOf('8pm')).toBe('20:00');
    expect(digestTimeOf('24:00')).toBe('20:00');
    expect(digestTimeOf('07:30')).toBe('07:30');
    expect(digestTimeOf(' 21:05 ')).toBe('21:05');
  });

  test('a digest is due once the owner’s clock is at the time, and not again that local day', () => {
    const at = (iso: string) => Date.parse(iso);
    // 20:00 in Riyadh (UTC+3) is 17:00Z
    expect(digestDue('2026-12-13', at('2026-12-14T16:59:59Z'), 'Asia/Riyadh', '20:00')).toBe(false);
    expect(digestDue('2026-12-13', at('2026-12-14T17:00:00Z'), 'Asia/Riyadh', '20:00')).toBe(true);
    expect(digestDue('2026-12-13', at('2026-12-14T20:59:00Z'), 'Asia/Riyadh', '20:00')).toBe(true); // 23:59 local: a late pass still sends it
    expect(digestDue('2026-12-14', at('2026-12-14T17:30:00Z'), 'Asia/Riyadh', '20:00')).toBe(false); // already counted today
    // after the owner's midnight it is the next day: due again once the time has come
    expect(digestDue('2026-12-14', at('2026-12-14T21:00:00Z'), 'Asia/Riyadh', '20:00')).toBe(false); // 00:00 on the 15th, before 20:00
    expect(digestDue('2026-12-14', at('2026-12-15T17:00:00Z'), 'Asia/Riyadh', '20:00')).toBe(true);
    expect(digestDue('', at('2026-12-14T17:00:00Z'), 'Asia/Riyadh', '20:00')).toBe(true); // none yet
    // the picked time counts to the minute
    expect(digestDue('', at('2026-12-14T04:29:00Z'), 'Asia/Riyadh', '07:30')).toBe(false);
    expect(digestDue('', at('2026-12-14T04:30:00Z'), 'Asia/Riyadh', '07:30')).toBe(true);
    expect(digestTimePassed(at('2026-12-14T17:00:00Z'), 'Asia/Riyadh', '20:00')).toBe(true);
    expect(digestTimePassed(at('2026-12-14T16:59:00Z'), 'Asia/Riyadh', '20:00')).toBe(false);
  });

  test('a day is called by its date in a line of text, whatever the reader’s zone', () => {
    expect(dayWord('2026-12-20')).toBe('Dec 20');
    expect(dayWord('2026-12-20', true)).toBe('Sun, Dec 20, 2026');
    expect(isDay('2026-12-20')).toBe(true);
    expect(isDay('2026-12-2')).toBe(false);
    expect(isTime('07:30')).toBe(true);
    expect(isTime('7:30')).toBe(false);
  });

  test('the note is trimmed and the places turned off keep only text', () => {
    const v = vacationOf(true, null, '  Back Monday ', [PLACE_DMS, 3, '', 'C1']);
    expect(v.note).toBe('Back Monday');
    expect(v.off).toEqual([PLACE_DMS, 'C1']);
  });
});
