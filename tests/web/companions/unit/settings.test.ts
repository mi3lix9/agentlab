import type { Companion, SettingField } from '@agentlab/core/hub-companions';
import { guessSlack, reviewsField, reviewsOff, summaryOf, visible } from '@/features/companions/utils/settings';
import { whoByChannel } from '@/features/companions/utils/who';

const people = [
  { value: 'U1', label: 'Mona Haddad' },
  { value: 'U2', label: 'Jamie Rivera' },
  { value: 'U3', label: 'Sara' },
];

describe('guessSlack', () => {
  it('matches a GitHub login to the Slack person with the same name', () => {
    expect(guessSlack('Jamie-Rivera', people)).toBe('U2');
    expect(guessSlack('mona-dev', people)).toBe('U1');
  });

  it('suggests nobody when nothing is close, rather than guessing wrong', () => {
    expect(guessSlack('zx3lix9', people)).toBe('');
    expect(guessSlack('ab', people)).toBe('');
  });
});

const mode: SettingField = {
  key: 'mode',
  label: 'When it takes work',
  type: 'choice',
  value: 'tag',
  options: [{ value: 'tag', label: 'Restricted' }],
};
const access: SettingField = {
  key: 'access',
  label: 'People who can give it work',
  type: 'people',
  value: ['U_ALI', '3003', '491701234567@s.whatsapp.net', 'discord:1093456789012345678'],
  options: [
    { value: 'U_ALI', label: 'Ali' },
    { value: '3003', label: 'Alex (Telegram)' },
    { value: 'discord:1093456789012345678', label: 'Omar (Discord)' },
  ],
  app_of: {
    U_ALI: 'slack',
    '3003': 'telegram',
    '491701234567@s.whatsapp.net': 'whatsapp',
    'discord:1093456789012345678': 'discord',
  },
};
const requests: SettingField = {
  key: 'requests_channel',
  label: 'Requests channel',
  type: 'text',
  source: 'channels',
  value: 'C1',
};

describe('the Reviews switch', () => {
  const field: SettingField = { key: 'reviews', label: 'Reviews', type: 'bool', value: false };
  const of = (...settings: SettingField[]) => ({ settings }) as Companion;

  it('is off only when the companion says so; one without the switch has reviews on', () => {
    expect(reviewsOff(of(field))).toBe(true);
    expect(reviewsOff(of({ ...field, value: true }))).toBe(false);
    expect(reviewsOff(of(mode))).toBe(false);
    expect(reviewsField(of(mode))).toBeUndefined();
  });

  it('is not one of the settings pages fields: the companion page has it', () => {
    expect(visible(of(mode, field), {}).map((f) => f.key)).toEqual(['mode']);
  });
});

describe('who can use it, by chat app', () => {
  it("tells apps apart by the hub's app_of, not by their ids", () => {
    const groups = whoByChannel([{ ...access, app_of: { U_ALI: 'telegram' } }], ['slack', 'telegram']);
    expect(groups.map((g) => [g.app, g.fields[0]?.value])).toEqual([
      ['slack', []],
      ['telegram', ['U_ALI']],
    ]);
  });

  it('gives each app its own people, and Slack the mode and the requests channel', () => {
    const groups = whoByChannel([mode, access, requests], ['slack', 'telegram', 'whatsapp']);
    expect(groups.map((g) => [g.app, g.byNumber, g.fields.map((f) => f.key)])).toEqual([
      ['slack', false, ['mode', 'access', 'requests_channel']],
      ['telegram', false, ['access']],
      ['whatsapp', true, ['access']],
    ]);
    expect(groups.map((g) => g.fields.find((f) => f.key === 'access')?.value)).toEqual([
      ['U_ALI'],
      ['3003'],
      ['491701234567@s.whatsapp.net'],
    ]);
    const line = groups[0]?.fields
      .map((f) => summaryOf(f, [{ id: 'C1', name: 'leafy-requests', member: true }]))
      .join(' · ');
    expect(line).toBe('Restricted · you + 1 person · Requests: #leafy-requests');
  });

  it('gives Discord its own people, by their qualified ids', () => {
    const groups = whoByChannel([mode, access, requests], ['telegram', 'discord']);
    expect(groups.map((g) => [g.app, g.byNumber, g.fields.map((f) => f.key)])).toEqual([
      ['telegram', false, ['mode', 'access', 'requests_channel']],
      ['discord', false, ['access']],
    ]);
    const field = groups[1]?.fields[0];
    expect([field?.value, field?.options?.map((o) => o.label)]).toEqual([
      ['discord:1093456789012345678'],
      ['Omar (Discord)'],
    ]);
  });

  it('shows only the apps it is on; without Slack the requests channel is the next app’s', () => {
    const groups = whoByChannel([access, requests], ['whatsapp', 'telegram']);
    expect(groups.map((g) => [g.app, g.fields.map((f) => f.key)])).toEqual([
      ['whatsapp', ['access']],
      ['telegram', ['access', 'requests_channel']],
    ]);
  });
});

describe('vacation mode settings', () => {
  const vacation: SettingField = {
    key: 'vacation',
    label: 'Vacation mode',
    type: 'bool',
    value: true,
    group: 'vacation',
  };
  const places: SettingField = {
    key: 'vacation_off',
    label: 'Where it does not answer',
    type: 'places',
    value: [],
    group: 'vacation',
  };

  it('keeps them off the generic settings pages: they have a page of their own', () => {
    const d = { settings: [mode, vacation, places] } as unknown as Companion;
    expect(visible(d, {}).map((f) => f.key)).toEqual(['mode']);
  });
});
