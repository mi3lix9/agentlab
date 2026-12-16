// The owner's people list for the apps suite, in process: the channels service's PeopleList over an in-memory channels.db,
// fed by each fake app's own address book. A channel is the companion's key of the app (slack, telegram, whatsapp) and an
// identity's id is the companion's own, as for a companion whose channels are the bare ones.
import { chat, type PeopleList } from '#backend/src/features/channels/index.ts';
import { openMemory, reposOf, type Memory } from '#tests/backend/support/channels/db.ts';
import type { ChatApp } from '@agentlab/core/chat-apps';

const KEYS: ChatApp[] = ['slack', 'telegram', 'whatsapp'];

export interface TestPeople {
  list: PeopleList;
  // what the port was told, in order
  told: { a: string; b: string; reason: string }[];
  // the apps' address books into the list (the service does it as an app goes live and every few minutes)
  refresh: () => void;
  close: () => void;
}

// Plug the list into the companion's chat (chat.usePeople); the caller closes it.
export function plugList(): TestPeople {
  const memory: Memory = openMemory();
  const repos = reposOf(memory.db);
  repos.channels.sync(
    KEYS.map((app) => ({ id: app, app, owner: 'owner', label: app, attach: [] })),
    Date.now(),
  );
  const list = repos.people;
  const told: TestPeople['told'] = [];
  const refresh = (): void => {
    for (const key of KEYS) {
      const t = chat.transportOf(key);
      if (t) list.sync(key, t.addressBook(), Date.now());
    }
  };
  chat.usePeople({
    ref: (uid) => (chat.attached(uid) ? { channel: chat.keyOf(uid), id: uid } : null),
    uid: (spot) => spot.id,
    channelOf: (ident) => chat.keyOf(ident),
    resolve: (ask) => Promise.resolve(list.resolve(ask)),
    seen: (a, b, reason) => {
      told.push({ a: `${a.channel}/${a.id}`, b: `${b.channel}/${b.id}`, reason });
      list.seen(a, b, reason);
      return Promise.resolve();
    },
  });
  return {
    list,
    told,
    refresh,
    close: () => {
      chat.usePeople(null);
      memory.close();
    },
  };
}
