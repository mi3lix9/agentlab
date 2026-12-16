// A transport's sync answers (contracts/channels LOOKUPS), worked out here so a companion's RemoteTransport can give
// them at once: for what an inbound event or a read names, for the whole directory, and for a call it asks about.
import type { ThreadMessage, Transport } from '@agentlab/platform/chat';
import { lookupKey, type Directory, type Flags, type Lookup, type LookupCall } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';

// The transport's answer to one call; a call it can't answer is left out (the companion falls back). `access` is the
// asking companion's attachment list: on a bot channel the service routes everything to it and leaves who may give work
// to the companion, which asks accessIn, so whom the person admitted there must be part of the answer.
function answer(t: Transport, call: LookupCall, access: readonly string[]): unknown {
  const [fn, a = '', b = ''] = call;
  switch (fn) {
    case 'name':
      return t.name(a);
    case 'avatar':
      return t.avatar(a);
    case 'mention':
      return t.mention(a);
    case 'findUser':
      return t.findUser(a, b ? b.split(',') : []);
    case 'isDm':
      return t.isDm(a);
    case 'contextKind':
      return t.contextKind(a);
    case 'nameForAgent':
      return t.nameForAgent(a);
    case 'channelName':
      return t.channelName(a);
    case 'channelRef':
      return t.channelRef(a);
    case 'via':
      return t.via(a);
    case 'isGuest':
      return t.isGuest(a);
    case 'guestPrivate':
      return t.guestPrivate(a);
    case 'accessIn':
      return t.accessIn(a, b) || access.includes(b);
    case 'link':
      return t.link(a, b);
    case 'permalink':
      return t.permalink(a, b);
    case 'messageAt':
      return t.messageAt(a);
    case 'readable':
      return t.readable(a);
    case 'ask':
      return t.ask(a);
  }
}

export function answers(
  t: Transport,
  calls: readonly LookupCall[],
  log: Logger,
  access: readonly string[] = [],
): Lookup[] {
  const out: Lookup[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    const key = lookupKey(call);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const value = answer(t, call, access);
      if (value !== undefined) out.push([key, value]);
    } catch (error) {
      log.info(`lookup ${call[0]} failed:`, String(error));
    }
  }
  return out;
}

// What a companion asks about a person.
export function aboutPerson(user: string): LookupCall[] {
  return user
    ? [
        ['name', user],
        ['nameForAgent', user],
        ['avatar', user],
        ['mention', user],
      ]
    : [];
}

// ...about a conversation.
export function aboutConversation(conversation: string): LookupCall[] {
  if (!conversation) return [];
  return [
    ['isDm', conversation],
    ['contextKind', conversation],
    ['nameForAgent', conversation],
    ['channelName', conversation],
    ['channelRef', conversation],
    ['via', conversation],
    ['isGuest', conversation],
    ['guestPrivate', conversation],
  ];
}

// ...about a message in it.
export function aboutMessage(conversation: string, ts: string): LookupCall[] {
  return conversation && ts
    ? [
        ['link', conversation, ts],
        ['permalink', conversation, ts],
      ]
    : [];
}

// ...about a text it was given.
export function aboutText(text: string): LookupCall[] {
  return text
    ? [
        ['readable', text],
        ['ask', text],
      ]
    : [];
}

// Everything a message heard names: its sender, its conversation, the message and its thread, its words.
export function aboutHeard(m: {
  channel: string;
  ts: string;
  thread: string | null;
  user: string | null;
  text: string;
  raw_text: string;
}): LookupCall[] {
  const user = m.user ?? '';
  return [
    ...aboutPerson(user),
    ...aboutConversation(m.channel),
    ...aboutMessage(m.channel, m.ts),
    ...(m.thread ? aboutMessage(m.channel, m.thread) : []),
    ...aboutText(m.text),
    ...aboutText(m.raw_text),
    ...(user ? ([['accessIn', m.channel, user]] as LookupCall[]) : []),
  ];
}

// Everything a read of a thread names.
export function aboutThread(conversation: string, msgs: readonly ThreadMessage[]): LookupCall[] {
  return [
    ...aboutConversation(conversation),
    ...msgs.flatMap((m) => [
      ...aboutPerson(m.user),
      ...aboutMessage(conversation, m.ts),
      ...aboutText(m.text),
      ...aboutText(m.raw_text),
    ]),
  ];
}

export function flagsOf(t: Transport): Flags {
  return {
    APP: t.APP,
    ACTS_AS_OWNER: t.ACTS_AS_OWNER,
    HISTORY: t.HISTORY,
    KNOWS_DELETIONS: t.KNOWS_DELETIONS,
    PUBLIC_BOT: t.PUBLIC_BOT,
    TOPICS: t.TOPICS,
    GROUP_TOPICS: t.GROUP_TOPICS,
    OWN_ACCOUNT: t.OWN_ACCOUNT,
    REPLIES_ONLY: t.REPLIES_ONLY,
    TRIGGER: t.TRIGGER,
    NATIVE: t.NATIVE,
    SIGNS: t.SIGNS,
    GROUP_DIRECT: t.GROUP_DIRECT,
    TEAM_GROUPS: t.TEAM_GROUPS,
    GROUP_ACCESS: t.GROUP_ACCESS,
    GUEST_FILES: t.GUEST_FILES,
    AUTO_SETTLE: t.AUTO_SETTLE,
    ROUTE_BY_NAME: t.ROUTE_BY_NAME,
    GONE: [...t.GONE],
  };
}

// The directory: who and what the channel knows now, with the answers about all of them.
export function directoryOf(t: Transport, owner: string, log: Logger): Directory {
  const colleagues = t.colleagues().map((p) => ({ id: p.id, name: p.name, avatar: p.avatar }));
  const conversations = t.channels().map((c) => ({ id: c.id, name: c.name, member: c.member }));
  const botUser = t.botUser();
  const dmOwner = t.dmOwner();
  const calls: LookupCall[] = [
    ...aboutPerson(owner),
    ...aboutPerson(botUser),
    ...aboutConversation(dmOwner),
    ...colleagues.flatMap((p) => aboutPerson(p.id)),
    ...conversations.flatMap((c) => aboutConversation(c.id)),
  ];
  return {
    flags: flagsOf(t),
    workspace: t.workspace(),
    botUser,
    owner,
    dmOwner,
    connected: t.connected(),
    paired: t.paired(),
    pairingDetail: t.pairingDetail(),
    connectionError: t.connectionError(),
    colleagues,
    conversations,
    lookups: answers(t, calls, log),
  };
}
