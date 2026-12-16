// The Channels page: the person's chat-app connections (their channels service's), each one's state and secrets, and
// the companions attached to it with their own triggers, access and name there. A channel is its owner's alone; an
// admin sees everyone else's app and state only. Adding, removing, attaching and detaching are host jobs (agentctl
// changes the cluster's channels and applies them); pausing, resuming, restarting and linking WhatsApp ask the service.
import { adapter, ADAPTERS, isChatApp, sharable } from '@agentlab/core/chat-apps';
import { labelTaken } from '@agentlab/core/channel-rules';
import { companions, displayName, person as personOf, type ClusterChannel } from '@agentlab/platform/cluster';
import {
  ChannelId,
  collision,
  triggerProblem,
  triggersOf,
  type Attachment,
  type ChannelStatus,
} from '@agentlab/core/channels';
import { COMPANION_PORT } from '@agentlab/core/hub-companion';
import { PeopleAct, type PeoplePage } from '@agentlab/core/hub-people';
import { ChannelLabel, PERSON_ID, Words, type Manage } from '@agentlab/core/host';
import { mineChannel, mineCompanion, person, type Json, type View } from '@/features/display/index.ts';
import { linkPhone } from './phone.ts';
import { channelSlug } from './slug.ts';
import { Refusal } from '@/core/answer.ts';
import { isFile } from '@/core/files.ts';
import { asString as str } from '@agentlab/platform/utils/json';

const named = (text: string): boolean => Words.safeParse(text).success;

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => str(x).trim()).filter(Boolean) : [];
}

// The viewer's person ('' without a signed-in person of their own).
function viewerPerson(v: View): string {
  const email = person(v.ctx);
  return email ? personOf(email) : '';
}

// The files the person sets on a channel of `app`: the registry's, those the secrets map describes (a WhatsApp
// channel's bridge keys are agentctl's own).
function appSecrets(v: View, app: string): { file: string; label: string; how: string; required: boolean }[] {
  const { required, optional } = adapter(app).secrets;
  return [...required.map((f) => [f, true] as const), ...optional.map((f) => [f, false] as const)].flatMap(
    ([file, needed]) => {
      const info = v.services.secrets.appFile(file);
      if (!info || info['generated']) return [];
      return [{ file, label: info.label ?? file, how: info.how ?? '', required: needed }];
    },
  );
}

function isSet(v: View, id: string, file: string): boolean {
  try {
    return v.services.secrets.value(`channels/${id}/${file}`).trim() !== '';
  } catch {
    return false;
  }
}

// The viewer's companions, which they may attach.
function ownCompanions(v: View): { name: string; display: string }[] {
  return [...companions(v.ctx.cluster).keys()]
    .filter((name) => mineCompanion(v.ctx, name))
    .map((name) => ({ name, display: displayName(v.ctx.cluster, name) }));
}

// The words that call it there: none on a bot channel, where its one companion is addressed by @mention, DM or reply.
function wordsOf(app: string, a: Attachment): string[] {
  return sharable(app) ? triggersOf(a) : [];
}

function attachView(v: View, app: string, a: Attachment): Json {
  return {
    companion: a.companion,
    display: displayName(v.ctx.cluster, a.companion),
    name: a.name,
    default: a.default,
    triggers: a.triggers,
    words: wordsOf(app, a),
    access: a.access,
  };
}

function mineView(v: View, c: ClusterChannel, status: ChannelStatus | undefined, reachable: boolean): Json {
  return {
    id: c.id,
    app: c.app,
    label: c.label,
    state: status?.state ?? (reachable ? 'connecting' : null),
    reason: status?.reason ?? null,
    retries: status?.retries ?? 0,
    detail: status?.detail ?? '',
    link: status?.link ?? null,
    attach: c.attach.map((a) => attachView(v, c.app, a)),
    // a bot channel holds one companion; a channel on the owner's own account is shared through trigger words
    shared: sharable(c.app),
    takesMore: sharable(c.app) || c.attach.length === 0,
    secrets: appSecrets(v, c.app).map((s) => ({ ...s, set: isSet(v, c.id, s.file) })),
  };
}

export async function channelsPage(v: View): Promise<Json> {
  const who = viewerPerson(v);
  const all = v.ctx.cluster.channels;
  const people = [...new Set(all.map((c) => c.owner))].filter((p) => p === who || v.ctx.viewer.admin);
  const answers = new Map(await Promise.all(people.map(async (p) => [p, await v.services.channels.list(p)] as const)));
  const statusOf = (c: ClusterChannel): ChannelStatus | undefined => answers.get(c.owner)?.find((s) => s.id === c.id);
  const reachable = who !== '' && answers.get(who) !== null;
  return {
    person: who,
    reachable: reachable || !all.some((c) => c.owner === who),
    apps: ADAPTERS.map((a) => ({
      id: a.id,
      name: a.name,
      icon: a.icon,
      about: a.words.about,
      pairing: a.pairing,
      account: a.account,
      secrets: appSecrets(v, a.id),
    })),
    mine: all.filter((c) => c.owner === who).map((c) => mineView(v, c, statusOf(c), reachable)),
    companions: ownCompanions(v),
    // an admin sees what app each other channel is on, and its state: never its label, attachments or secrets
    others: v.ctx.viewer.admin
      ? all
          .filter((c) => c.owner !== who)
          .map((c) => ({
            id: c.id,
            app: c.app,
            owner: c.owner,
            state: statusOf(c)?.state ?? null,
            reason: statusOf(c)?.reason ?? null,
          }))
      : [],
  };
}

// The People page: the viewer's own people across their chat apps (their channels service's list). Nobody else's, an
// admin's included: the list is read from the viewer's own service alone.
export async function peoplePage(v: View, find = ''): Promise<PeoplePage> {
  const who = viewerPerson(v);
  const none: PeoplePage = { person: who, reachable: true, people: [], found: [], suggestions: [], ambiguous: 0 };
  if (!who || !v.ctx.cluster.channels.some((c) => c.owner === who)) return none;
  const list = await v.services.channels.people(who, find.slice(0, 100));
  return list ? { person: who, reachable: true, ...list } : { ...none, reachable: false };
}

// What the viewer does to their own people list: merge two people (confirming a suggestion), turn a suggestion down,
// unlink an identity, or split a person.
export async function peopleAct(v: View, b: Json): Promise<string> {
  const who = viewerPerson(v);
  if (!who || !v.ctx.cluster.channels.some((c) => c.owner === who))
    throw new Refusal('The people list is its owner’s.');
  const act = PeopleAct.safeParse(b);
  if (!act.success) throw new Refusal('That is not a change to the people list.');
  await v.services.channels.peopleAct(who, act.data);
  return 'Done.';
}

// The channels a companion of the viewer's listens on, with its name and words on each (its companion page).
export function listensOn(v: View, companion: string): Json[] {
  if (!mineCompanion(v.ctx, companion)) return [];
  return v.ctx.cluster.channels.flatMap((c) => {
    const a = c.attach.find((x) => x.companion === companion);
    return a
      ? [{ id: c.id, app: c.app, label: c.label, name: a.name, default: a.default, words: wordsOf(c.app, a) }]
      : [];
  });
}

// A new channel's id from its label: unique in the cluster, a channel id's rules.
export function newId(label: string, app: string, taken: ReadonlySet<string>): string {
  let base = channelSlug(label, app, 36);
  if (!ChannelId.safeParse(base).success) base = app;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

function ownChannel(v: View, id: string): ClusterChannel {
  const c = v.ctx.cluster.channels.find((x) => x.id === id);
  if (!c || !mineChannel(v.ctx, id)) throw new Refusal('Only the person a channel is for changes it.');
  return c;
}

async function job(v: View, m: Manage): Promise<void> {
  await v.services.host.manage(v.ctx.viewer.email, m);
}

// A channel's name: its rules, and none of the person's other channels named the same.
function checkLabel(v: View, owner: string, label: string, id: string): void {
  if (!ChannelLabel.safeParse(label).success)
    throw new Refusal('Name it with letters, digits and spaces (40 at most).');
  if (labelTaken(v.ctx.cluster.channels, owner, id, label))
    throw new Refusal(`You have a channel named ${label} already.`);
}

export async function channelAdd(v: View, b: Json): Promise<string> {
  const email = person(v.ctx);
  if (!email || !v.ctx.cluster.agents.some((a) => personOf(a.owner) === personOf(email)))
    throw new Refusal('Channels are for people with an agent.');
  const app = str(b['app']);
  if (!isChatApp(app)) throw new Refusal(`Pick ${ADAPTERS.map((a) => a.name).join(', ')}.`);
  const label = str(b['label']).trim() || adapter(app).name;
  checkLabel(v, personOf(email), label, '');
  const id = newId(label, app, new Set(v.ctx.cluster.channels.map((c) => c.id)));
  await job(v, { op: 'channel.add', id, app, owner: email, label });
  return `Adding ${label}; it shows here in a moment.`;
}

export async function channelAct(v: View, id: string, what: string, b: Json): Promise<string> {
  const c = ownChannel(v, id);
  const owner = c.owner;
  switch (what) {
    case 'secret': {
      const file = str(b['file']);
      if (!appSecrets(v, c.app).some((s) => s.file === file))
        throw new Refusal(`${c.label} has no ${file || 'such file'}.`);
      const value = str(b['value']).trim();
      if (!value) throw new Refusal('Paste the value first.');
      const app = adapter(c.app);
      if (file === app.secrets.owner && !app.rawId.test(value)) throw new Refusal(`That isn't a ${app.name} user ID.`);
      const name = `channels/${id}/${file}`;
      if (!v.services.secrets.save(name, `${value}\n`, !isFile(v.services.secrets.path(name)))) return 'No change.';
      if ((await v.services.channels.list(owner)) === null)
        return 'Saved; it takes effect when the channels service runs.';
      await v.services.channels.control(owner, id, 'RESTART');
      return `Saved; ${c.label} reconnects with it.`;
    }
    case 'pause':
      await v.services.channels.control(owner, id, 'PAUSE');
      return `${c.label} is paused.`;
    case 'resume':
      await v.services.channels.control(owner, id, 'RESUME');
      return `${c.label} is connecting again.`;
    case 'restart':
      await v.services.channels.control(owner, id, 'RESTART');
      return `${c.label} is reconnecting.`;
    case 'whatsapp-link': {
      if (adapter(c.app).pairing !== 'device') throw new Refusal(`${c.label} is not a WhatsApp channel.`);
      const phone = linkPhone(str(b['phone']));
      await v.services.channels.link(owner, id, phone);
      return phone
        ? 'Asking WhatsApp for a code; it shows here in a few seconds.'
        : 'The QR code shows here in a few seconds.';
    }
    case 'remove':
      await job(v, { op: 'channel.remove', id });
      return `Removing ${c.label}; its secrets are kept in the archive.`;
    case 'attach':
      return attach(v, c, b);
    case 'detach': {
      const companion = str(b['companion']);
      if (!c.attach.some((a) => a.companion === companion))
        throw new Refusal(`${displayName(v.ctx.cluster, companion)} is not on ${c.label}.`);
      await job(v, { op: 'channel.detach', id, companion });
      return `${displayName(v.ctx.cluster, companion)} stops listening on ${c.label}.`;
    }
    case 'move': {
      const companion = str(b['companion']);
      const nice = displayName(v.ctx.cluster, companion);
      if (sharable(c.app)) throw new Refusal(`${c.label} is shared: attach or detach its companions instead.`);
      if (!c.attach.length) throw new Refusal(`No companion is on ${c.label} yet: attach one.`);
      if (!mineCompanion(v.ctx, companion)) throw new Refusal('Move it to one of your own companions.');
      if (c.attach.some((a) => a.companion === companion)) throw new Refusal(`${nice} is on ${c.label} already.`);
      await job(v, { op: 'channel.move', id, companion });
      return `${c.label} moves to ${nice} in a moment.`;
    }
    case 'label': {
      const label = str(b['label']).trim();
      if (label === c.label) return 'No change.';
      checkLabel(v, owner, label, id);
      await job(v, { op: 'channel.rename', id, label });
      return `${c.label} is named ${label} in a moment.`;
    }
    default:
      throw new Refusal('Unknown action.');
  }
}

// Attaching (or changing an attachment): refused here, naming the trigger, when it would collide with another's.
async function attach(v: View, c: ClusterChannel, b: Json): Promise<string> {
  const companion = str(b['companion']);
  const nice = displayName(v.ctx.cluster, companion);
  if (!mineCompanion(v.ctx, companion)) throw new Refusal('Attach one of your own companions.');
  const name = str(b['name']).trim() || nice;
  if (!named(name)) throw new Refusal('Its name there: letters, digits and spaces (60 at most).');
  const triggers = strings(b['triggers']);
  const bad = triggerProblem(triggers);
  if (bad) throw new Refusal(bad);
  const access = strings(b['access']);
  if (access.length > 200) throw new Refusal('200 people at most.');
  for (const p of access)
    if (!PERSON_ID.test(p)) throw new Refusal(`${p} is not a person's id on ${adapter(c.app).name}.`);
  const mine: Attachment = {
    companion,
    name,
    default: b['default'] === true,
    triggers,
    access,
    hooks: `http://companion-${companion}:${COMPANION_PORT}`,
  };
  const why = collision(c.app, [...(c.attach as Attachment[]).filter((a) => a.companion !== companion), mine]);
  if (why) throw new Refusal(`Not saved: ${why}.`);
  await job(v, { op: 'channel.attach', id: c.id, companion, name, default: mine.default, triggers, access });
  return `${nice} listens on ${c.label} in a moment.`;
}
