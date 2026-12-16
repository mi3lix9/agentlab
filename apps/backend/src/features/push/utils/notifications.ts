// The Notifications page: the person's own phone, their agents being watched and their recent pushes.
import { AlertKind } from '@agentlab/core/host';
import { asString as str } from '@agentlab/platform/utils/json';
import { ownerOf } from '@agentlab/platform/cluster';
import { person, shownProfiles, type Ctx, type Json, type View, type ViewServices } from '@/features/display/index.ts';
import { Refusal } from '@/core/answer.ts';
import { ping, type Result } from './bark.ts';
import { sendNow } from './senders.ts';
import { DEFAULTS } from './settings.ts';

const ACTS = new Set(['test', 'mute', 'encrypt', 'minutes', 'enckey', 'key', 'unlink', 'alert']);

// The signed-in person's own phone: its settings, their agents being watched, and their own recent pushes.
export async function notifications(v: View): Promise<Json> {
  const who = person(v.ctx);
  const s = who ? v.services.push.settings(who) : { ...DEFAULTS };
  const mine = shownProfiles(v.ctx).filter((p) => ownerOf(v.ctx.cluster, p) === who); // pings go to an agent's owner only
  const watching = v.services.watcher?.status ?? new Map<string, string>();
  const recent = (who ? v.services.push.history(who) : []).slice(0, 15).map((r) => ({
    at: r.at,
    kind: r.ok ? 'sent' : 'failed',
    ok: r.ok,
    title: r.title + (r.subtitle ? ` · ${r.subtitle}` : ''),
    detail: r.ok ? r.body : `not sent: ${r.detail}`,
  }));
  return {
    configured: Boolean(v.services.bark.url),
    barkUp: await v.services.bark.serverUp(),
    barkPublic: v.services.env.barkPublic,
    person: who,
    agents: mine.length,
    watching: mine.filter((n) => watching.get(n) === 'watching').length,
    settings: {
      deviceKey: s.device_key,
      minMinutes: s.min_minutes,
      muted: s.muted,
      encrypt: s.encrypt,
      encKey: s.enc_key,
      reregister: s.device_key ? s.reregister : null, // Bark has no push token for this phone since then
    },
    alerts: v.ctx.viewer.admin ? s.alerts : null, // homelab alerts: admins only
    recent,
  };
}

// The signed-in person's own iPhone (Bark) settings.
export async function notification(h: ViewServices, ctx: Ctx, act: string, b: Json): Promise<string> {
  const who = person(ctx);
  if (!ACTS.has(act)) throw new Refusal('Unknown action.');
  if (!who) throw new Refusal('Sign in to set up notifications: they go to the phone of the person signed in.');
  const { push } = h;
  const test = async (): Promise<Result> => {
    const first = [...ctx.viewer.agents][0] ?? '';
    const url = first ? h.t3.newestChatLink(first) : '';
    const body = 'If you can read this, agent notifications work.';
    const p = ping({
      person: who,
      title: 'Agents · Test',
      body,
      subtitle: 'Sent from the hub',
      level: 'timeSensitive',
      group: 'test',
      url,
    });
    return sendNow(h, p);
  };
  switch (act) {
    case 'test': {
      const [ok, detail] = await test();
      return ok ? 'Test sent.' : `Not sent: ${detail}`;
    }
    case 'mute':
      return push.update(who, { muted: !push.settings(who).muted }).muted ? 'Muted.' : 'Unmuted.';
    case 'encrypt':
      return push.update(who, { encrypt: !push.settings(who).encrypt }).encrypt ? 'Encryption on.' : 'Encryption off.';
    case 'minutes': {
      const n = Math.trunc(Number(b['minutes']) || 3);
      push.update(who, { min_minutes: Math.max(0, Math.min(240, n)) });
      return 'Saved.';
    }
    case 'alert': {
      // homelab alerts are ops: an admin's alone
      if (!ctx.viewer.admin) throw new Refusal('Homelab alerts go to admins only.');
      const kind = AlertKind.safeParse(b['kind']);
      if (!kind.success) throw new Refusal('Which alert?');
      const alerts = push.settings(who).alerts;
      const on = !alerts[kind.data];
      push.update(who, { alerts: { ...alerts, [kind.data]: on } });
      return on ? 'Alert on.' : 'Alert off.';
    }
    case 'enckey': {
      const key = str(b['key']).trim();
      if (key.length !== 16) throw new Refusal('The key is 16 characters.');
      push.update(who, { enc_key: key });
      return 'Key saved.';
    }
    case 'key': {
      // links the person's iPhone: the key must be one this Bark server gave out, and a test push follows at once
      const key =
        str(b['deviceKey'])
          .trim()
          .replace(/^https?:\/\/[^/]+\//, '')
          .split('/')[0] ?? '';
      if (!key) throw new Refusal('Paste the key the Bark app shows under this server.');
      if (/^[0-9a-f]{64}$/.test(key)) {
        throw new Refusal("That is the phone's Apple push token. Paste the short key shown under the server in Bark.");
      }
      const known = await h.bark.check(key);
      if (known === 'unknown') {
        throw new Refusal(
          "This server doesn't know that key. Add the server in Bark first (step 2), then copy its key.",
        );
      }
      if (known === 'no-token') {
        // linked all the same: the page then says what to fix, and a test push checks it
        push.update(who, {
          device_key: key,
          reregister: { at: Date.now(), reason: 'device token invalid' },
        });
        return 'iPhone linked, but Bark on it has no push token. Open Bark, allow notifications, then add this server again.';
      }
      push.update(who, { device_key: key, reregister: null });
      const [ok, detail] = await test();
      return ok ? 'iPhone linked. A test push is on its way.' : `iPhone linked, but the test push failed: ${detail}`;
    }
    default:
      push.update(who, { device_key: '', reregister: null });
      return 'iPhone unlinked: nothing is sent until you link one again.';
  }
}
