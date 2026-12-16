// The adapter contract: every chat app's adapter, loaded from the registry and driven through its own fake, does the
// same things the same way. A new app passes this suite unchanged once its folder exports `adapter` and `fakeChannel`.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_APPS, adapter as registered, type ChatApp } from '@agentlab/core/chat-apps';
import type { WhatsappLink } from '#packages/platform/src/companion/index.ts';
import { logger } from '@agentlab/platform/log';
import type { ChannelContext, ChannelStore, Message } from '#packages/platform/src/chat/contract.ts';
import { settled } from '#packages/platform/src/chat/later.ts';
import { loadAdapter } from '#packages/platform/src/chat/registry.ts';
import { secretsIn } from '#packages/platform/src/chat/secret.ts';
import type { FakeChannel, MakeFakeChannel } from '#packages/platform/src/chat/testing.ts';
import { SECRET } from '#packages/platform/src/chat/whatsapp/fake.ts';

// Each app's owner as its fake knows them (WhatsApp learns its owner from the linked phone).
const OWNERS: Record<ChatApp, string> = {
  slack: 'U_OWNER',
  telegram: '1001',
  whatsapp: '',
  discord: 'discord:1100000000000000001',
};

class MemoryStore implements ChannelStore {
  rows: Record<string, unknown> = {};
  links: (WhatsappLink | null)[] = [];
  storeAll(): Record<string, unknown> {
    return structuredClone(this.rows);
  }
  storePut(values: Readonly<Record<string, unknown>>): void {
    Object.assign(this.rows, structuredClone(values));
  }
  storeDelete(keys: readonly string[]): void {
    for (const k of keys) delete this.rows[k];
  }
  event(): void {
    // the hub's audit list: nothing to keep here
  }
  whatsappLink(link: WhatsappLink | null): void {
    this.links.push(link);
  }
}

function context(app: ChatApp, id: string): ChannelContext & { store: MemoryStore } {
  let owner = OWNERS[app];
  const access: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), `adapter-${id}-`));
  writeFileSync(join(dir, 'whatsapp-gowa.env'), `APP_BASIC_AUTH=companion:secret\nWHATSAPP_WEBHOOK_SECRET=${SECRET}\n`);
  return {
    app,
    id,
    name: id[0]?.toUpperCase() + id.slice(1),
    log: logger(`adapter-${id}`, () => {}),
    secret: secretsIn(dir),
    files: join(dir, 'files'),
    agentFiles: `/workspace/.companion/${id}`,
    store: new MemoryStore(),
    policy: {
      owner: () => owner,
      learnOwner: (uid) => {
        owner = uid;
      },
      hasAccess: (uid) => Boolean(uid) && (uid === owner || access.includes(uid ?? '')),
      accessList: () => [...access],
      giveAccess: (uid, on) => {
        if (access.includes(uid) === on) return false;
        if (on) access.push(uid);
        else access.splice(access.indexOf(uid), 1);
        return true;
      },
      dryRun: () => false,
      feature: () => undefined,
      replaceChannel: () => [],
      guestHoldMs: () => 8000,
      triggers: () => [],
    },
  };
}

async function open(app: ChatApp, id: string): Promise<[FakeChannel, MemoryStore, Message[], ChannelContext]> {
  const ctx = context(app, id);
  const { fakeChannel } = (await import(`../../../../packages/platform/src/chat/${app}/fake.ts`)) as {
    fakeChannel: MakeFakeChannel;
  };
  const fake = await fakeChannel(ctx);
  const heard: Message[] = [];
  fake.transport.onMessage((m) => {
    heard.push(m);
  });
  return [fake, ctx.store, heard, ctx];
}

const opened: FakeChannel[] = [];
afterEach(async () => {
  await settled();
  for (const f of opened.splice(0)) await f.transport.close();
});

for (const app of CHAT_APPS) {
  test(`${app}: the registry's adapter is its folder's, named as the registry names the app`, async () => {
    const a = await loadAdapter(app);
    expect(a.app).toBe(app);
    const [fake] = await open(app, 'leafy');
    opened.push(fake);
    expect<string>(fake.transport.APP).toBe(registered(app).name);
  });

  test(`${app}: the owner's message reaches the handler as theirs, and an answer goes back to them`, async () => {
    const [fake, , heard, ctx] = await open(app, 'leafy');
    opened.push(fake);
    await fake.ownerWrites('what is on today');
    await settled();
    expect(heard).toHaveLength(1);
    const m = heard.at(0);
    expect(m?.user).toBe(ctx.policy.owner());
    expect(m?.text).toContain('what is on today');
    expect(m?.channel).toBe(fake.ownerChat);
    const ts = await fake.transport.post(fake.ownerChat, null, 'Three meetings.');
    expect(ts).not.toBeNull();
    expect(fake.transport.lastError()).toBe('');
    expect(fake.sent().some((s) => s.includes('Three meetings.'))).toBe(true);
  });

  test(`${app}: two channels of the same app run side by side, each hearing and sending only its own`, async () => {
    const [one, , heardOne] = await open(app, 'leafy');
    const [two, , heardTwo] = await open(app, 'sage');
    opened.push(one, two);
    await one.ownerWrites('only for the first');
    await settled();
    expect(heardOne.map((m) => m.text).join(',')).toContain('only for the first');
    expect(heardTwo).toHaveLength(0);
    await two.transport.post(two.ownerChat, null, 'from the second');
    expect(two.sent().some((s) => s.includes('from the second'))).toBe(true);
    expect(one.sent().some((s) => s.includes('from the second'))).toBe(false);
  });

  test(`${app}: every row its transport keeps carries the adapter's prefix`, async () => {
    const { storeKeys } = await loadAdapter(app);
    const [fake, store] = await open(app, 'leafy');
    await fake.ownerWrites('remember this');
    await fake.transport.post(fake.ownerChat, null, 'noted');
    await settled();
    await fake.transport.close();
    const keys = Object.keys(store.rows);
    if (!storeKeys) expect(keys).toEqual([]);
    else for (const k of keys) expect(k.startsWith(storeKeys)).toBe(true);
  });
}
