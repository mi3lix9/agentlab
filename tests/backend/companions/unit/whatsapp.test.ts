// The people who may call a WhatsApp companion in their chat with its owner (hub/tests/test_whatsapp_people.py): added
// by number and removed on the hub, by its owner alone, in the one `access` setting the bot's "/allow" and "/deny" write.
import { person } from '@agentlab/platform/cluster';
import { beforeEach, describe, expect, test } from 'bun:test';
import { seedSettings, storedSettings } from '#tests/backend/support/hub/companion-settings.ts';
import { channelsOf } from '#tests/backend/support/hub/fixtures.ts';
import { editCluster, post, proved, testHub, type Answer, type TestHub } from '#tests/backend/support/hub/harness.ts';

const FRIEND = '491701234567@s.whatsapp.net';
const ADMIN = proved('admin@example.com');

let t: TestHub;
let folder: string; // the companion's folder: its settings are in its companion.db
beforeEach(() => {
  t = testHub();
  folder = t.hub.companions.folder('scout');
  seedSettings(folder, { access: ['U_ALEX'] });
  onApps(['slack', 'whatsapp']);
});

function onApps(list: string[]): void {
  editCluster(t, (conf) => {
    const others = (conf['channels'] as { id: string }[]).filter((c) => !c.id.startsWith('scout-'));
    conf['channels'] = [...others, ...channelsOf('scout', person('admin@example.com'), list)];
  });
}

const access = (): string[] => storedSettings(folder)['access'] as string[];

async function ask(what: string, body: Record<string, unknown>, who = ADMIN): Promise<Answer> {
  return post(t, `/api/companions/scout/${what}`, body, who);
}

function said(a: Answer): string {
  const body = a.json as { message?: unknown; error?: unknown };
  return String(a.status === 200 ? body.message : body.error);
}

describe('WhatsApp people', () => {
  test('the owner adds by number and removes, keeping everyone else', async () => {
    expect(said(await ask('whatsapp-allow', { phone: '+49 (170) 123-4567' }))).toContain('+491701234567 can call');
    await ask('whatsapp-allow', { phone: '0049 170 1234567' }); // the same person, once
    expect(access()).toEqual(['U_ALEX', FRIEND]);
    await ask('whatsapp-deny', { person: FRIEND });
    expect(access()).toEqual(['U_ALEX']);
  });

  test('a number needs its country code', async () => {
    for (const phone of ['0170 1234567', '12', '+49 abc', '']) {
      const a = await ask('whatsapp-allow', { phone });
      expect([phone, a.status, said(a).includes('country code')]).toEqual([phone, 400, true]);
    }
    // Slack's people are Slack's to change
    expect(said(await ask('whatsapp-deny', { person: 'U_ALEX' }))).toContain('not a WhatsApp person');
    expect(access()).toEqual(['U_ALEX']);
  });

  test('a page shown before a change on the phone brings nobody back', async () => {
    await ask('whatsapp-allow', { phone: '+491701234567' });
    seedSettings(folder, { access: ['U_ALEX'] }); // "/deny" in their chat meanwhile
    await ask('whatsapp-allow', { phone: '+447700900123' });
    expect(access()).toEqual(['U_ALEX', '447700900123@s.whatsapp.net']);
  });

  test("each chat app's group changes one person, leaving the others as the file has them", async () => {
    seedSettings(folder, { access: ['U_ALEX', '3003', FRIEND] });
    await ask('settings', { key: 'access', person: 'U_ALI', on: true }); // the Slack group's picker
    await ask('settings', { key: 'access', person: '3003', on: false }); // the Telegram group's Remove
    expect(access()).toEqual(['U_ALEX', FRIEND, 'U_ALI']);
    expect(said(await ask('settings', { key: 'access', person: 'bad id', on: true }))).toContain('Not a Slack person');
  });

  test('only its owner, and only on WhatsApp', async () => {
    editCluster(t, (conf) => {
      (conf['auth'] as Record<string, unknown>)['admins'] = ['admin@example.com', 'boss@example.com'];
    });
    const boss = proved('boss@example.com'); // an admin, but not the person it works for
    for (const what of ['whatsapp-allow', 'whatsapp-deny']) {
      expect([what, (await ask(what, { phone: '+491701234567' }, boss)).status]).toEqual([what, 403]);
    }
    onApps(['slack']);
    expect(said(await ask('whatsapp-allow', { phone: '+491701234567' }))).toContain('not on');
    expect(access()).toEqual(['U_ALEX']);
  });
});
