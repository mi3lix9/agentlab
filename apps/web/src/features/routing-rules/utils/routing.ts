import type {
  Channel,
  Match,
  NoticeKind,
  Routing,
  RoutingTry,
  Rule,
  RuleAction,
  Where,
  Work,
} from '@agentlab/core/hub-companions';
import type { ChatAppId } from '@agentlab/core/hub-parts';
import { CHAT_APPS, chatApp } from '@/shared/utils/companion';
import { capitalize } from '@/shared/utils/format';

// The Routing tab's words. A rule reads as a sentence of tokens: "When [someone else] asks for [a task] [in Slack]
// [about anything] [in any folder], then [send its notices] to [Telegram]". Each token is one part of policy.Match or
// policy.Action (companion/policy.py).

/** Each kind of notice to you (companion/policy.py), as the Routing tab names it. */
export const NOTICE_KINDS: Record<NoticeKind, { label: string; about: string }> = {
  approval: { label: 'Approvals', about: 'A post, a change or a login waiting for your yes' },
  question: { label: 'Questions', about: 'It asked you something in a conversation' },
  finished: { label: 'Finished work', about: "A turn's end, and a poll you can close" },
  failed: { label: 'Failures', about: "Work that didn't go through" },
  review: { label: 'Review batches', about: 'Pull request reviews a colleague or the hub asked for' },
};

/** A token's choice: how the sentence reads it, and what it means. */
export interface Choice<V extends string = string> {
  value: V;
  label: string;
  about: string;
}

/** A match part left out: it matches everything. */
export const ANY = '*';

/** A rule being shaped: saved (with its id) or not yet. */
export type RuleDraft = Pick<Rule, 'match' | 'action' | 'note' | 'enabled'> & { id?: string };

type Who = NonNullable<Match['by']>;

export const WHO: Choice<Who | typeof ANY>[] = [
  { value: ANY, label: 'anyone', about: 'You or anyone else' },
  { value: 'owner', label: 'you', about: 'Only what you ask for yourself' },
  { value: 'person', label: 'someone else', about: 'A colleague, or anyone who is not you' },
  { value: 'access', label: 'anyone with access', about: 'You, and the people you gave access' },
];

export const WORK: Choice<Work>[] = [
  { value: 'task', label: 'a task', about: 'Something asked in a conversation' },
  { value: 'review', label: 'a review', about: 'A pull request review a colleague or the hub asked for' },
  { value: 'errand', label: 'an errand', about: 'Something asked of you, done as you' },
  { value: 'post', label: 'a post from the hub', about: 'A message you sent it from the hub' },
  { value: 'poll', label: 'a poll', about: 'A poll it runs, until you close it' },
];

export const DO: Choice<RuleAction['do']>[] = [
  { value: 'notify', label: 'send its notices', about: 'Approvals, questions and the rest go to one place you pick' },
  { value: 'post', label: 'post its result', about: 'Offer the finished answer to a channel, after your preview' },
  { value: 'instructions', label: 'add instructions', about: 'Extra instructions it follows for this work' },
  { value: 'approval', label: 'hold every post', about: 'Nothing it writes goes out until you say yes' },
];

const appName = (a: string) => CHAT_APPS[a]?.name ?? a;

/** Where the work came in: any app (the hub too) or one of its apps. */
export const whereChoices = (apps: ChatAppId[]): Choice[] => [
  { value: ANY, label: 'anywhere', about: 'In any app, or from the hub' },
  ...apps.map((a) => ({ value: a, label: `in ${appName(a)}`, about: `Only what came in on ${appName(a)}` })),
];

/** Where a kind of notice can go; a rule's notices can't go to where the work started (`rule`). */
export function destChoices(r: Pick<Routing, 'apps' | 'home'>, rule?: boolean): Choice[] {
  const home = {
    value: 'home',
    label: `home (${appName(r.home)})`,
    about: 'Your chat with it in the app you made home',
  };
  const apps = r.apps.map((a) => ({ value: a, label: appName(a), about: `Your chat with it in ${appName(a)}` }));
  if (rule) return [home, ...apps];
  return [
    { value: 'origin', label: 'where the work started', about: 'Its own thread, or your chat in that app' },
    home,
    ...apps,
  ];
}

/** "a task or a review"; nothing picked reads "anything". */
export const workLabel = (work: Work[] | undefined) =>
  work?.length
    ? WORK.filter((w) => work.includes(w.value))
        .map((w) => w.label)
        .join(' or ')
    : 'anything';

/** 'mentioning "invoice" or "bill"'; none reads "about anything". */
export const wordsLabel = (words: string[] | undefined) =>
  words?.length ? `mentioning ${words.map((w) => `“${w}”`).join(' or ')}` : 'about anything';

/** "in app/mobile"; none reads "in any folder". */
export const projectLabel = (project: string | undefined) =>
  project ? `in ${project.replace(/^\/workspace\//, '')}` : 'in any folder';

/** "invoice, bill" → ['invoice', 'bill']. */
export const wordsOf = (text: string) =>
  text
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);

/** The match with one part set, or left out when `value` is ANY or empty. */
export function withMatch<K extends keyof Match>(match: Match, key: K, value: Match[K] | typeof ANY): Match {
  const rest: Match = Object.fromEntries(Object.entries(match).filter(([k]) => k !== key));
  const empty = value === ANY || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
  return empty ? rest : { ...rest, [key]: value };
}

/** A new action of kind `kind`, or the old one when it is that kind already. channel: the first one it could post in. */
export function actionOf(kind: RuleAction['do'], old: RuleAction, channel = ''): RuleAction {
  if (kind === old.do) return old;
  if (kind === 'notify') return { do: 'notify', to: 'home' };
  if (kind === 'instructions') return { do: 'instructions', text: '' };
  if (kind === 'post') return { do: 'post', channel };
  return { do: 'approval' };
}

/** What a rule still needs before it can be saved, or null. */
export function missing(a: RuleAction): string | null {
  if (a.do === 'instructions' && !a.text.trim()) return 'Write its instructions';
  if (a.do === 'post' && !a.channel) return 'Pick a channel';
  return null;
}

const mark = (c: Channel) => `${c.app ? chatApp(c.app).channelMark : '#'}${c.name}`;

/** The channels it can post in, each read with its app's mark ('#general'). */
export const postable = (channels: Channel[] | undefined): Choice[] =>
  (channels ?? [])
    .filter((c) => c.member)
    .map((c) => ({ value: c.id, label: mark(c), about: c.app ? `A channel in ${appName(c.app)}` : 'A channel' }));

/** How a channel id reads: its app's mark and name ('#general'), else the id. */
export function channelLabel(channels: Channel[] | undefined, id: string): string {
  const c = channels?.find((ch) => ch.id === id);
  return c ? mark(c) : id;
}

/** The one item a drag moved, and how many places (up is negative); null when nothing moved. */
export function moved(before: string[], after: string[]): { id: string; by: number } | null {
  const id = after.find((k) => {
    const rest = (list: string[]) => list.filter((x) => x !== k).join('\n');
    return before.indexOf(k) !== after.indexOf(k) && rest(before) === rest(after);
  });
  return id === undefined ? null : { id, by: after.indexOf(id) - before.indexOf(id) };
}

/** A piece of work that matches `m`, as the dry run takes it: the first of each part, from someone else when anyone
 * would do (whose work most rules are about), in `home` when it could come from anywhere. */
export function exampleOf(m: Match, home: ChatAppId): Record<string, unknown> {
  return {
    origin: m.came_in_on ?? home,
    work: m.work?.[0] ?? 'task',
    by: m.by === 'owner' ? 'owner' : 'person',
    access: m.by === 'access',
    project: m.project ?? '',
    text: m.words?.join(' ') ?? '',
    kind: 'approval',
  };
}

/** "Telegram", or "where it started (Slack)". */
export const whereText = (w: Where) => (w.origin ? `where it started (${appName(w.to)})` : appName(w.to));

/** Why a notice goes where it goes, as the owner reads it: the rule or setting that decided, or that its app was out
 * of reach. decider: the rule the dry run named ('' for the one tried unsaved); rules: the saved ones, for its name. */
export function reason(w: Where, decider: string | null, rules: Pick<Rule, 'id' | 'note'>[], kind: NoticeKind): string {
  const fallback = /^fallback: (\S+) is not reachable$/.exec(w.why);
  if (fallback) return `${appName(fallback[1] ?? '')} can’t be reached right now`;
  if (w.why.startsWith('rule')) {
    if (decider === '') return 'this rule';
    return ruleRef(rules, decider) ?? w.why;
  }
  return `your ${NOTICE_KINDS[kind].label} setting`;
}

/** 'rule “Reviews from Slack”', or 'rule 2' for one without a name. */
function ruleRef(rules: Pick<Rule, 'id' | 'note'>[], id: string | null): string | null {
  const n = rules.findIndex((r) => r.id === id);
  const rule = rules[n];
  if (!rule) return null;
  return rule.note ? `rule “${rule.note}”` : `rule ${n + 1}`;
}

/** What a rule does right now to work like it (the dry run of its own example), and whether that is what it says:
 * 'ok' when it decides, 'warn' when another rule comes first or its place can't be reached, 'idle' when it is off. */
export function verdict(
  rule: RuleDraft,
  answer: RoutingTry,
  rules: Pick<Rule, 'id' | 'note'>[],
  channelName: (id: string) => string,
): { tone: 'ok' | 'warn' | 'idle'; text: string } {
  if (!rule.enabled) return { tone: 'idle', text: 'Off: work like this goes by the other rules and your settings.' };
  const self = rule.id ?? '';
  const decider = answer.first[rule.action.do];
  if (decider !== self) {
    const other = ruleRef(rules, decider);
    return other
      ? { tone: 'warn', text: `${capitalize(other)} comes first, so this one never applies. Move it higher.` }
      : { tone: 'warn', text: 'This doesn’t apply to work like this.' };
  }
  const a = rule.action;
  if (a.do === 'notify') {
    const w = answer.notices.approval;
    if (w.why.startsWith('fallback'))
      return { tone: 'warn', text: `${reason(w, self, rules, 'approval')}, so its notices go to ${whereText(w)}.` };
    return { tone: 'ok', text: `Right now its notices go to ${whereText(w)}.` };
  }
  if (a.do === 'post')
    return { tone: 'ok', text: `Its result is offered to ${channelName(a.channel)}; you preview it first.` };
  if (a.do === 'instructions') return { tone: 'ok', text: 'It follows these instructions for work like this.' };
  return { tone: 'ok', text: 'Every post waits for your yes.' };
}

/** A rule to add in one tap. */
export interface Template {
  title: string;
  rule: RuleDraft;
}

const named = (title: string, match: Match, action: RuleAction): Template => ({
  title,
  rule: { match, action, note: title, enabled: true },
});

/** Three or four rules that fit its apps and channels, for an empty list. */
export function templates(r: Pick<Routing, 'apps' | 'home'>, channels: Channel[] | undefined): Template[] {
  const other = r.apps.find((a) => a !== r.home);
  const [channel] = postable(channels);
  return [
    named('Approve what others ask for', { by: 'person' }, { do: 'approval' }),
    other
      ? named(`Others’ work in ${appName(other)}`, { by: 'person' }, { do: 'notify', to: other })
      : named('Others’ work comes home', { by: 'person' }, { do: 'notify', to: 'home' }),
    ...(channel
      ? [named(`Reviews to ${channel.label}`, { work: ['review'] }, { do: 'post', channel: channel.value })]
      : []),
    named('Urgent comes home', { words: ['urgent'] }, { do: 'notify', to: 'home' }),
  ];
}
