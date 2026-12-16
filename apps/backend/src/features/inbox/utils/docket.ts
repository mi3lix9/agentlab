// The Docket service's notices for a person (contracts' docket-notify): one web push to each of their devices, naming
// the issue but never its text; Home's Needs-you row comes from Docket itself (counts only). An ask (a run waiting on
// them) is also a Bark push to their iPhone, as every other thing waiting on them is.
import type { Input } from '@agentlab/core';
import type { notify } from '@agentlab/core/docket-notify';
import type { ViewServices } from '@/features/display/index.ts';
import { ping } from '@/features/push/index.ts';

type Notice = Input<typeof notify>;

const SAID: Record<Notice['kind'], string> = {
  mention: 'Someone mentioned you',
  reply: 'A reply for you',
  assigned: 'An issue is yours now',
  ask: 'Your agent asks you about an issue',
  invite: 'You are invited to a board',
  status: 'An issue you follow is closed',
};

export async function notifyDocket(h: ViewServices, n: Notice): Promise<void> {
  const person = n.person.trim().toLowerCase();
  const message = {
    title: `Docket · ${n.issue || n.board}`,
    body: SAID[n.kind],
    url: n.issue ? `/docket?issue=${encodeURIComponent(n.issue)}` : '/docket?inbox=1',
    tag: `docket/${n.board}/${n.issue || 'invite'}`,
    badge: n.unread,
  };
  for (const sub of h.push.subscriptions(person)) {
    await h.background.webPush({ person, endpoint: sub.endpoint, case: message.tag, message });
  }
  if (n.kind === 'ask') await pingAsk(h, person, message.title, message.body);
}

// No phone linked, muted, or one Bark has no push token for: nothing to send.
async function pingAsk(h: ViewServices, person: string, title: string, body: string): Promise<void> {
  const s = h.push.settings(person);
  if (s.muted || !s.device_key || s.reregister) return;
  await h.background.bark(
    ping({ person, title: `✋ ${title}`, body, level: 'timeSensitive', group: 'docket', kind: 'ask' }),
  );
}
