// The page's button actions: each answers the toast text; a Refusal carries a message for the person.
import type { ChatApp } from '@agentlab/core/chat-apps';
import { companions, displayName } from '@agentlab/platform/cluster';
import { APPS, apps } from '@/features/agents/index.ts';
import { mineCompanion, type Ctx, type ViewServices } from '@/features/display/index.ts';
import { NotQueued, Refusal } from '@/core/answer.ts';
import { whatsappPerson } from '@/features/channels/index.ts';
import { reviewing } from '@/features/reviews/index.ts';
import type { HubAsk } from '@/features/companions/asks.client.ts';
import { text } from '@/core/utils/shapes.ts';
import { checked, DMS } from './view.ts';

type Json = Record<string, unknown>;

const str = text;

async function restartCompanion(h: ViewServices, name: string): Promise<boolean> {
  const snapshot = await h.host.snapshot();
  const c = snapshot.containers.items.find(
    (r) => r.stack === `agentlab-companion-${name}` || r.name === `companion-${name}`,
  );
  if (!c) return false;
  await h.host.restart(c.name);
  return true;
}

// What the owner asks of their companion (or, for a restart, an admin of anyone's).
export async function companion(h: ViewServices, ctx: Ctx, name: string, what: string, b: Json): Promise<string> {
  try {
    return await act(h, ctx, name, what, b);
  } catch (error) {
    if (error instanceof NotQueued) throw new Refusal(`Couldn't reach ${displayName(ctx.cluster, name)}: try again.`);
    throw error;
  }
}

async function act(h: ViewServices, ctx: Ctx, name: string, what: string, b: Json): Promise<string> {
  const c = ctx.cluster;
  if (!companions(c).has(name)) throw new Refusal('Unknown companion.');
  const nice = displayName(c, name);
  const list = apps(c, name);
  const ask = (a: HubAsk): Promise<void> => h.background.ask(name, a);
  const db = h.companions.db(name);
  switch (what) {
    case 'restart':
      if (!(await restartCompanion(h, name))) throw new Refusal(`No ${name} container found.`);
      return `${nice} is restarting.`;
    case 'remove':
      await h.host.manage(ctx.viewer.email, { op: 'companion.remove', companion: name });
      return `Removing ${nice}; it stops within a minute.`;
    case 'poll': {
      // multiple choice, a closing time (epoch ms), or close now
      const poll = str(b['poll']);
      if (!db.pollOpen(poll)) throw new Refusal('That poll is not open.');
      const change: Extract<HubAsk, { type: 'poll' }> = { type: 'poll', poll };
      if ('multiple' in b) change.multiple = Boolean(b['multiple']);
      if (b['closes']) {
        const closes = Number(b['closes']);
        if (!(closes > Date.now())) throw new Refusal('Pick a closing time in the future.');
        change.closes = closes;
      }
      if (b['close']) change.close = true;
      if (Object.keys(change).length === 2) throw new Refusal('Nothing to change.');
      await ask(change);
      return b['close'] ? 'Poll closing.' : `Saved. ${nice} updates the poll within seconds.`;
    }
    case 'whatsapp-allow':
    case 'whatsapp-deny': {
      const on = what === 'whatsapp-allow';
      const who = on ? whatsappPerson(str(b['phone'])) : str(b['person']);
      await h.answered('companion.whatsapp-access', h.companions.setWhatsappAccess(name, who, on));
      return on
        ? `+${who.split('@')[0] ?? ''} can call ${nice} in your WhatsApp chat with them.`
        : `Taken back: they can no longer call ${nice}.`;
    }
    case 'home': {
      const app = str(b['app']);
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      await h.settings.change(name, app as ChatApp, { set: 'home' }, ctx.viewer.email);
      return `${APPS[app] ?? app} is home: what belongs to no conversation reaches you there.`;
    }
    case 'pause': {
      const app = str(b['app']);
      const paused = b['paused'] !== false;
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      await h.settings.change(name, app as ChatApp, { set: 'paused', paused }, ctx.viewer.email);
      await restartCompanion(h, name); // the companion reads which apps are paused when it starts
      return `${APPS[app] ?? app} is ${paused ? 'paused' : 'on again'}; ${nice} restarts in a moment.`;
    }
    case 'feature': {
      const app = str(b['app']);
      const key = str(b['key']);
      const link = h.companions.companion(name).apps.find((a) => a.id === app);
      const field = link?.features.find((f) => f.key === key);
      if (!field) throw new Refusal(`${nice} has no such feature there.`);
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      if (field.type === 'bool' && typeof b['value'] !== 'boolean') throw new Refusal('Say on or off.');
      const value = checked(field, b['value']);
      await h.settings.change(name, app as ChatApp, { set: 'feature', key, value }, ctx.viewer.email);
      return `${field.label}: ${value === true ? 'on' : value === false ? 'off' : str(value)}.`;
    }
    case 'test': {
      const app = str(b['app']);
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      await ask({ type: 'test', app });
      return `Sending you a test message on ${APPS[app] ?? app}.`;
    }
    case 'remirror': {
      const task = str(b['task']);
      const found = db.task(task);
      if (!found) throw new Refusal('That case is not there any more.');
      const verdict = found[0].capabilities.copyAgain;
      if (!verdict.ok) throw new Refusal(verdict.reason);
      if (!db.hasThread(task)) throw new Refusal('Nothing of that case is saved yet, so there is nothing to copy.');
      await ask({ type: 'remirror', task });
      return `Copying the conversation again. ${nice} removes the old copy as it goes.`;
    }
    case 'stop': {
      if (!mineCompanion(ctx, name)) throw new Refusal('Only the person this companion works for stops its tasks.');
      const found = db.task(str(b['task']));
      if (!found) throw new Refusal('That task is not there any more.');
      const verdict = found[0].capabilities.stop;
      if (!verdict.ok) throw new Refusal(verdict.reason);
      if (!(await h.background.stop(name, found[0].id))) {
        return `${nice} isn't answering right now, maybe restarting. The hub keeps trying and stops it as soon as ${nice} is back.`;
      }
      return `Stopping it. ${nice} says so here once T3 shows it stopped.`;
    }
    case 'pulls':
      await ask({ type: 'pulls' });
      return 'Refreshing.';
    case 'channels':
      await ask({ type: 'channels' });
      return 'Refreshing the channel list.';
    case 'review': {
      const pr = db.pull(str(b['pr']));
      if (!pr) throw new Refusal('That pull request is not in the list any more; refresh it.');
      const reviewsOn = !h.companions.settings(name).some(([f, value]) => f.key === 'reviews' && value === false);
      const turnedDown = reviewing.gate(
        { source: 'hub', by: null, approvedBy: null },
        { id: `${str(pr['repo'])}#${str(pr['number'])}`, reviewsOn, paused: false, isAuthor: false },
      );
      if (turnedDown.kind === 'refuse') throw new Refusal(turnedDown.text);
      await ask({ type: 'review', repo: str(pr['repo']), number: Number(pr['number']) });
      return `Reviewing #${str(pr['number'])}. ${nice} posts the result on the pull request.`;
    }
    case 'secret': {
      const changed = await h.answered(
        'companion.secret',
        h.companions.saveSecret(name, str(b['file']), str(b['value'])),
      );
      return changed ? `Saved; ${nice} restarts with it.` : 'No change.';
    }
    case 'decide':
    case 'undo':
    case 'change':
      if (!mineCompanion(ctx, name)) throw new Refusal('Only the person this companion works for decides for it.');
      return decide(h, name, nice, what, b);
    case 'ask': {
      const text = str(b['text']).trim();
      const channel = str(b['channel']);
      if (!text) throw new Refusal('Write what you want first.');
      if (text.length > 4000) throw new Refusal('That is too long (4000 characters at most).');
      const known = new Map((h.companions.channels(name) ?? []).map((ch) => [ch.id, ch]));
      const picked = known.get(channel);
      if (channel && !picked) throw new Refusal('Unknown channel.');
      if (picked && !picked.member) throw new Refusal(`${nice} is not in #${picked.name} yet: invite it there first.`);
      await ask({
        type: 'task',
        text,
        channel,
        review: b['review'] !== false && b['review'] !== 0 && b['review'] !== '',
      });
      // it works in your DM in the app it posts to, else its home app
      const app = picked ? picked.app || list[0] : h.companions.settingsOf(name).home;
      return `Sent. ${nice} is on it; follow along in your ${DMS[app ?? ''] ?? DMS['slack'] ?? ''}.`;
    }
    case 'settings': {
      const f = await h.answered(
        'companion.setting',
        b['person']
          ? h.companions.setPerson(name, str(b['key']), str(b['person']), b['on'] === true)
          : h.companions.setSetting(name, str(b['key']), b['value']),
      );
      return `${f.label} saved. ${nice} picks it up within seconds.`;
    }
    default:
      throw new Refusal('Unknown action.');
  }
}

// The owner's yes or no on a decision still waiting: the companion runs it like its card's button. A yes waits
// HOLD_MS in the hub's queue first, so it can be undone; the latest answer replaces one still held.
async function decide(h: ViewServices, name: string, nice: string, what: string, b: Json): Promise<string> {
  const id = str(b['id']);
  if (what === 'undo') {
    if (!(await h.background.unhold(name, id))) throw new Refusal('Too late to undo: it has gone to the companion.');
    return 'Undone: nothing was sent.';
  }
  const row = h.companions
    .db(name)
    .decisions()
    .find((d) => d.id === id);
  if (what === 'decide' && typeof b['approve'] !== 'boolean') throw new Refusal('Say yes or no.');
  if (what === 'change') {
    const text = str(b['text']).trim();
    if (!text) throw new Refusal('Say what to change first.');
    if (text.length > 500) throw new Refusal('Keep it to one line (500 characters at most).');
    if (row?.state !== 'waiting')
      throw new Refusal('That is not waiting any more: it was decided, replaced or withdrawn.');
    if (!row.change) throw new Refusal(`${nice} cannot take a change to this yet: decline it and tell it why.`);
    await h.background.unhold(name, id);
    await h.background.ask(name, { type: 'change', decision: id, text });
    return `Sent: ${nice} changes it and asks you again.`;
  }
  if (row?.state !== 'waiting')
    throw new Refusal('That is not waiting any more: it was decided, replaced or withdrawn.');
  if (b['approve'] === true) {
    const heldMs = await h.background.hold(name, id);
    return `${row.yes}: ${nice} acts in ${(heldMs / 1000).toFixed(0)} s.`;
  }
  await h.background.unhold(name, id);
  await h.background.ask(name, { type: 'decide', decision: id, approve: false });
  return `${row.no}: ${nice} is on it.`;
}
