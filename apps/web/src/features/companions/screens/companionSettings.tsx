import { useState } from 'react';
import {
  useChannelsRefresh,
  useCompanionInstructions,
  useCompanionLogs,
  useCompanionSecrets,
} from '@/shared/api/queries';
import { isDownish } from '@agentlab/core/channel-rules';
import type {
  Channel,
  Companion,
  CompanionSecret,
  GithubPerson,
  SettingField,
  SettingGroup,
} from '@agentlab/core/hub-companions';
import type { ChatAppId } from '@agentlab/core/hub-parts';
import { CHANNEL_STATE, CHAT_APPS, chatApp } from '@/shared/utils/companion';
import { ago, duration, plural } from '@/shared/utils/format';
import { overlaps, without } from '@/features/companions/utils/instructions';
import {
  authorsOf,
  guessSlack,
  inGroup,
  list,
  notIn,
  same,
  savedValues,
  summary,
  visible,
  whoGroups,
  type Author,
  type Link,
} from '@/features/companions/utils/settings';
import {
  useNow,
  BodyField,
  Console,
  FieldRow,
  FormSheet,
  GlyphTile,
  page,
  PersonMark,
  PickerSheet,
  press,
  RowMenu,
  TextField,
  type PickItem,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
  type Tone,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';

// A companion's settings, each page native: who can use it (one page per chat app), its reviews, where it posts,
// the advanced ones, its connection's secrets, its instructions and its health. A page of fields is a draft: nothing
// reaches the companion until Save.

/** Each settings page: its title and its row's icon ("who-<app>" pages are named by their chat app). */
const PAGES: Record<string, { title: string; icon: string }> = {
  channels: { title: 'Channels', icon: 'chat' },
  routing: { title: 'Notifications and routing', icon: 'bell' },
  instructions: { title: 'Instructions', icon: 'edit' },
  reviews: { title: 'Pull request reviews', icon: 'branch' },
  posts: { title: 'Where it posts', icon: 'send' },
  advanced: { title: 'Advanced', icon: 'gear' },
  connection: { title: 'Connection', icon: 'key' },
  diagnostics: { title: 'Diagnostics', icon: 'info' },
};

// the groups whose fields have a page of their own; a companion older than groups puts every setting under Advanced
const FIELD_PAGES: SettingGroup[] = ['reviews', 'posts', 'advanced'];

/** A settings page's title, or null for a page there is not. */
export function settingsTitle(d: Companion, sub: string): string | null {
  if (!sub.startsWith('who-')) return PAGES[sub]?.title ?? null;
  const groups = whoGroups(d, savedValues(d));
  const group = groups.find((g) => `who-${g.app}` === sub);
  if (!group) return null;
  return groups.length > 1 ? `${chatApp(group.app).name} access` : `Who can use ${d.display}`;
}

/** Its health: whether each chat app is connected, it reaches the agent, its heartbeat and template; the line that
 * leads them is how it is now. */
export function healthOf(d: Companion, now: number) {
  const h = d.health;
  const t = d.templateUpdate;
  const host = h.workspace.replace(/^https?:\/\//, '').replace(/\/$/, '');
  // what an offline companion last said about its connections is stale: it says nothing now
  const offline = d.state === 'offline';
  const stale: [string, Tone] = ['Unknown while offline', 'idle'];
  const apps: [string, string, Tone][] = d.apps.map((a) => {
    if (offline) return [a.name, ...stale];
    if (a.state === 'live') return [a.name, a.id === d.app && host ? `Connected · ${host}` : 'Connected', 'ok'];
    if (isDownish(a.state)) return [a.name, 'Not reachable', 'bad'];
    const [label, tone] = CHANNEL_STATE[a.state];
    return [a.name, label, tone === 'warn' ? 'warn' : 'idle'];
  });
  const rows: [string, string, Tone][] = [
    ...(apps.length ? apps : [[chatApp(d.app).name, ...stale] as [string, string, Tone]]),
    ['Heartbeat', d.seen ? ago(d.seen, now) : 'none yet', offline ? 'bad' : 'idle'],
    [
      'Agent (T3)',
      ...(offline
        ? stale
        : ([
            h.agentUp === null || h.agentUp === undefined ? 'Unknown' : h.agentUp ? 'Reaching it' : 'Not reaching it',
            h.agentUp ? 'ok' : h.agentUp === false ? 'bad' : 'idle',
          ] as [string, Tone])),
    ],
    [
      'Template',
      !t?.state || t.state === 'up-to-date' || t.state === 'merged'
        ? 'Up to date'
        : t.state === 'conflict'
          ? 'Update needs merging'
          : t.state === 'reverted'
            ? 'Last update reverted'
            : 'Update waiting',
      t?.state === 'conflict' || t?.state === 'reverted' ? 'warn' : 'idle',
    ],
  ];
  const worst = rows.find((r) => r[2] === 'bad') ?? rows.find((r) => r[2] === 'warn');
  const line = offline
    ? `Offline: no heartbeat ${d.seen ? `since ${ago(d.seen, now)}` : 'yet'}`
    : worst
      ? `${worst[0]}: ${worst[1]}`
      : d.state === 'live'
        ? 'All good'
        : `Not running (${d.state})`;
  const tone: Tone = offline ? 'bad' : worst ? worst[2] : 'ok';
  return { rows, line, tone };
}

/** Its health, row by row. */
export function Health({ d }: { d: Companion }) {
  const now = useNow(5000);
  const { rows, line, tone } = healthOf(d, now);
  const live = d.state === 'live';
  return (
    <Group
      header="Health"
      footer={
        d.problem
          ? `${live ? 'Last error, since recovered: ' : 'Error: '}${d.problem.length > 160 ? `${d.problem.slice(0, 160)}…` : d.problem}`
          : undefined
      }
    >
      <Row
        icon={<GlyphTile icon={tone === 'ok' ? 'check' : 'alert'} tone={tone === 'idle' ? undefined : tone} />}
        title={line}
      />
      {rows.map(([k, v, t]) => (
        <Row key={k} title={k} trailing={<Status tone={t}>{v}</Status>} />
      ))}
      {d.state !== 'offline' && d.since ? <Row title="Up" value={duration(now - d.since)} /> : null}
    </Group>
  );
}

/** The settings, as grouped rows each with its current value, opening its page. */
export function SettingsList({ d, onRemove }: { d: Companion; onRemove: () => void }) {
  const secrets = useCompanionSecrets(d.name).data?.items;
  const now = useNow(60_000);
  const channels = d.channels ?? [];
  const values = savedValues(d);
  const shown = visible(d, values);
  const base = `/companions/${d.name}/settings`;
  const missing = secrets?.filter((s) => !s.set && s.required).length ?? 0;
  const health = healthOf(d, now);
  const row = (sub: string, detail?: string, warn?: boolean, title?: string, icon?: string) => (
    <Row
      key={sub}
      icon={<GlyphTile icon={icon ?? PAGES[sub]?.icon ?? 'gear'} tone={warn ? 'warn' : undefined} />}
      title={title ?? PAGES[sub]?.title ?? sub}
      detail={detail}
      chevron
      render={page(`${base}/${sub}`)}
    />
  );
  const who = whoGroups(d, values);
  return (
    <>
      <Group header="Chat apps">
        {row(
          'channels',
          d.apps.length ? d.apps.map((a) => a.name).join(', ') : 'Where people reach it',
          d.apps.some((a) => isDownish(a.state)),
        )}
      </Group>
      {d.settings?.length ? (
        who.length > 0 && (
          <Group header={`Who can use ${d.display}`}>
            {who.map(({ app, fields }) => {
              const away = notIn(fields, channels);
              return row(
                `who-${app}`,
                away ? `Not in ${chatApp(app).channelMark}${away.name}` : summary(fields, channels),
                !!away,
                chatApp(app).name,
                chatApp(app).icon,
              );
            })}
          </Group>
        )
      ) : (
        <Group footer={`${d.display} shares its settings when it starts.`}>
          <Row icon={<GlyphTile icon="bot" />} title="No settings published yet" />
        </Group>
      )}
      {d.settings && (
        <Group>
          {row('routing', 'Where notices go, and rules')}
          {row('instructions', 'What it always keeps in mind')}
        </Group>
      )}
      {FIELD_PAGES.some((g) => inGroup(shown, g).length) && (
        <Group>
          {FIELD_PAGES.filter((g) => inGroup(shown, g).length).map((g) =>
            row(g, g === 'advanced' ? undefined : summary(inGroup(shown, g), channels) || undefined),
          )}
        </Group>
      )}
      <Group>
        {row('connection', !secrets ? 'Its tokens and keys' : missing ? `${missing} to set` : 'All set', missing > 0)}
        {row('diagnostics', health.line, health.tone === 'bad' || health.tone === 'warn')}
      </Group>
      <Group footer="The bot stops and its data (tasks, settings, secrets) is archived. Its code stays in the agent’s workspace.">
        <Row title={`Remove ${d.display}`} variant="destructive" render={press(onRemove)} />
      </Group>
    </>
  );
}

/** A settings page that is fields (who-<app>, reviews, posts, advanced), or null for one it doesn't draw. */
export function FieldPage({ d, sub }: { d: Companion; sub: string }) {
  const act = useAct();
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const values = { ...savedValues(d), ...draft };
  const channels = d.channels ?? [];
  const group = sub.startsWith('who-') ? whoGroups(d, values).find((g) => `who-${g.app}` === sub) : undefined;
  if (!group && !FIELD_PAGES.includes(sub as SettingGroup)) return null;
  const fields = group?.fields ?? inGroup(visible(d, values), sub as SettingGroup);
  // WhatsApp's people change one at a time, on their own (the owner also changes them from their phone)
  const byNumber = (f: SettingField) => !!group?.byNumber && f.type === 'people';
  const valueOf = (f: SettingField) => (f.key in draft ? draft[f.key] : f.value);
  const changed = fields.filter((f) => !byNumber(f) && f.key in draft && !same(draft[f.key], f.value));
  const away = notIn(
    fields.map((f) => ({ ...f, value: valueOf(f) })),
    channels,
  );
  const app = group?.app ?? d.app;
  const edit = (key: string, v: unknown) => {
    setDraft((was) => ({ ...was, [key]: v }));
  };
  const save = async () => {
    setBusy(true);
    const url = `/api/companions/${d.name}/settings`;
    const done: string[] = [];
    for (const f of changed) {
      const now = draft[f.key];
      let ok = true;
      if (f.type === 'people') {
        // one person at a time: the bot changes them too (WhatsApp's /allow), so a whole list could undo its change
        const was = list(f.value);
        const is = list(now);
        for (const person of [...is.filter((p) => !was.includes(p)), ...was.filter((p) => !is.includes(p))])
          ok = (await act(url, { key: f.key, person, on: is.includes(person) }, { quiet: true })) && ok;
      } else ok = await act(url, { key: f.key, value: now }, { quiet: true });
      if (ok) done.push(f.key);
    }
    setDraft((was) => Object.fromEntries(Object.entries(was).filter(([k]) => !done.includes(k))));
    setBusy(false);
  };
  return (
    <>
      {away && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="warn" />}
            title={`${d.display} is not in ${chatApp(app).channelMark}${away.name} yet`}
            detail="Invite it there"
          />
        </Group>
      )}
      {fields.map((f) =>
        byNumber(f) ? (
          <WhatsAppPeople key={f.key} name={d.name} field={f} />
        ) : (
          <Field
            key={f.key}
            d={d}
            app={app ?? ''}
            field={{ ...f, value: valueOf(f) }}
            onChange={(v) => {
              edit(f.key, v);
            }}
            channels={channels}
          />
        ),
      )}
      {fields.some((f) => !byNumber(f)) && (
        <Group
          footer={changed.length ? `${plural(changed.length, 'change')} not saved yet.` : 'Everything here is saved.'}
        >
          <Row
            icon={<GlyphTile icon="check" tone={changed.length ? 'accent' : undefined} />}
            title="Save changes"
            variant="action"
            disabled={!changed.length}
            loading={busy}
            render={press(() => void save())}
          />
          {changed.length > 0 && (
            <Row
              title="Discard changes"
              variant="action"
              render={press(() => {
                setDraft({});
              })}
            />
          )}
        </Group>
      )}
    </>
  );
}

const SEARCH: Record<string, string> = {
  channels: 'Search channels',
  github_people: 'Search GitHub people',
  github_repos: 'Search private repositories',
};

/** One setting as its own group: a switch, a list of choices, a value picked from a list, words, people or links. */
function Field({
  d,
  app,
  field: f,
  onChange,
  channels,
}: {
  d: Companion;
  app: ChatAppId;
  field: SettingField;
  onChange: (v: unknown) => void;
  channels: Channel[];
}) {
  const [picking, setPicking] = useState(false);
  const [looking, lookAgain] = useChannelsRefresh(d.name, channels);
  const github: GithubPerson[] = d.pulls?.github.people ?? [];
  const help = f.help || undefined;
  if (f.type === 'bool')
    return (
      <Group footer={help}>
        <SwitchRow title={f.label} checked={!!f.value} onCheckedChange={onChange} />
      </Group>
    );
  if (f.type === 'choice')
    return (
      <Group header={f.label} footer={help}>
        {(f.options ?? []).map((o) => (
          <Row
            key={o.value}
            title={o.label}
            detail={o.help}
            wrap
            trailing={String(f.value) === o.value ? <Icon name="check" /> : undefined}
            render={press(() => {
              onChange(o.value);
            })}
          />
        ))}
      </Group>
    );
  if (f.type === 'people') return <People app={app} field={f} onChange={onChange} />;
  if (f.type === 'links')
    return <Links app={app} field={f} onChange={onChange} authors={authorsOf(d)} github={github} />;
  const items: PickItem[] | null =
    f.source === 'channels'
      ? channels.map((c) => ({ value: c.id, label: `#${c.name}` }))
      : f.source === 'github_people'
        ? github.map((g) => ({ value: g.login, label: g.login, avatar: g.avatar }))
        : f.source === 'github_repos'
          ? (d.pulls?.github.repos ?? []).map((r) => ({ value: r, label: r }))
          : null;
  const text = typeof f.value === 'string' ? f.value : '';
  if (items?.length)
    return (
      <Group footer={help}>
        <Row
          title={f.label}
          value={items.find((i) => i.value === text)?.label ?? (text || 'None')}
          chevron
          render={press(() => {
            setPicking(true);
          })}
        />
        <PickerSheet
          open={picking}
          onOpenChange={setPicking}
          title={f.label}
          items={items}
          value={text}
          onPick={onChange}
          placeholder={SEARCH[f.source ?? 'channels']}
          empty={looking ? 'Looking for new channels…' : 'Nothing matches'}
          onMiss={f.source === 'channels' ? lookAgain : undefined}
        />
      </Group>
    );
  return (
    <Group header={f.label} footer={help}>
      <Row
        title={
          <TextField
            aria-label={f.label}
            value={text}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              onChange(e.target.value);
            }}
          />
        }
      />
    </Group>
  );
}

/** Who may tag it besides you, in one chat app: each with Remove, and Add from the app's people. */
function People({ app, field: f, onChange }: { app: ChatAppId; field: SettingField; onChange: (v: unknown) => void }) {
  const [adding, setAdding] = useState(false);
  const picked = list(f.value);
  const options = f.options ?? [];
  const byId = Object.fromEntries(options.map((o) => [o.value, o]));
  return (
    <Group header={f.label} footer={f.help || (picked.length ? undefined : 'Only you can tag it.')}>
      {picked.map((id) => {
        const label = byId[id]?.label ?? id;
        return (
          <Row
            key={id}
            icon={<PersonMark name={label} src={byId[id]?.avatar} />}
            title={label}
            trailing={
              <RowMenu
                label={`${label} options`}
                actions={[
                  {
                    label: 'Remove',
                    icon: 'close',
                    danger: true,
                    onSelect: () => {
                      onChange(picked.filter((p) => p !== id));
                    },
                  },
                ]}
              />
            }
          />
        );
      })}
      <Row
        icon={<GlyphTile icon="plus" />}
        title="Add a person"
        variant="action"
        disabled={!options.length}
        render={press(() => {
          setAdding(true);
        })}
      />
      <PickerSheet
        open={adding}
        onOpenChange={setAdding}
        title="Add a person"
        items={options
          .filter((o) => !picked.includes(o.value))
          .map((o) => ({ value: o.value, label: o.label, avatar: o.avatar ?? '', person: true }))}
        onPick={(id) => {
          if (id) onChange([...picked, id]);
        }}
        placeholder={options.length ? 'Search people' : chatApp(app).noPeople}
        empty="Nobody else matches"
      />
    </Group>
  );
}

/** GitHub people linked to the chat app: the authors of open pull requests come listed, each with a suggested match. */
function Links({
  app,
  field: f,
  onChange,
  authors,
  github,
}: {
  app: ChatAppId;
  field: SettingField;
  onChange: (v: unknown) => void;
  authors: Author[];
  github: GithubPerson[];
}) {
  const appName = chatApp(app).name;
  const pairs = Array.isArray(f.value) ? (f.value as Link[]) : [];
  const options = f.options ?? [];
  const people: PickItem[] = options.map((o) => ({
    value: o.value,
    label: o.label,
    avatar: o.avatar ?? '',
    person: true,
  }));
  const byId = Object.fromEntries(options.map((o) => [o.value, o]));
  const linked = new Map(pairs.map((p) => [p.github.toLowerCase(), p.slack]));
  const [picking, setPicking] = useState('');
  const [other, setOther] = useState(false);
  const link = (login: string, slack: string) => {
    const rest = pairs.filter((p) => p.github.toLowerCase() !== login.toLowerCase());
    onChange(slack ? [...rest, { github: login, slack }] : rest);
  };
  const known = new Set(authors.map((a) => a.login.toLowerCase()));
  const rows: Author[] = [
    ...authors,
    ...pairs.filter((p) => !known.has(p.github.toLowerCase())).map((p) => ({ login: p.github, avatar: '', prs: 0 })),
  ];
  const others = github.filter((g) => !linked.has(g.login.toLowerCase()) && !known.has(g.login.toLowerCase()));
  return (
    <Group header={f.label} footer={f.help || 'Each gets their review results in a direct message.'}>
      {rows.length === 0 && (
        <Row
          icon={<GlyphTile icon="branch" />}
          title="No pull requests yet"
          detail="Their authors show up here to link"
        />
      )}
      {rows.map((a) => {
        const current = linked.get(a.login.toLowerCase()) ?? '';
        const guess = current ? '' : guessSlack(a.login, options);
        return (
          <Row
            key={a.login}
            icon={<PersonMark name={a.login} src={a.avatar || undefined} />}
            title={a.login}
            detail={
              current
                ? `${byId[current]?.label ?? current} · gets their review results`
                : guess
                  ? `Probably ${byId[guess]?.label ?? guess}`
                  : a.prs
                    ? plural(a.prs, 'open pull request')
                    : 'Not linked'
            }
            trailing={
              <RowMenu
                label={`${a.login} options`}
                actions={[
                  ...(guess
                    ? [
                        {
                          label: `Link ${byId[guess]?.label ?? 'them'}`,
                          icon: 'check',
                          onSelect: () => {
                            link(a.login, guess);
                          },
                        },
                      ]
                    : []),
                  {
                    label: `Pick their ${appName} account`,
                    icon: 'person',
                    onSelect: () => {
                      setPicking(a.login);
                    },
                  },
                  ...(current
                    ? [
                        {
                          label: 'Unlink',
                          icon: 'close',
                          danger: true,
                          onSelect: () => {
                            link(a.login, '');
                          },
                        },
                      ]
                    : []),
                ]}
              />
            }
          />
        );
      })}
      <Row
        icon={<GlyphTile icon="plus" />}
        title="Link someone else"
        variant="action"
        render={press(() => {
          setOther(true);
        })}
      />
      <PickerSheet
        open={picking !== ''}
        onOpenChange={(o) => {
          if (!o) setPicking('');
        }}
        title={`${picking}’s ${appName} account`}
        items={people}
        value={linked.get(picking.toLowerCase()) ?? ''}
        onPick={(slack) => {
          link(picking, slack);
        }}
        placeholder={options.length ? `Search ${appName} people` : chatApp(app).noPeople}
        none="Not linked"
        empty="Nobody matches"
      />
      <PickerSheet
        open={other}
        onOpenChange={setOther}
        title="Their GitHub account"
        items={others.map((g) => ({ value: g.login, label: g.login, avatar: g.avatar }))}
        onPick={(login) => {
          if (login) setPicking(login);
        }}
        placeholder="Search GitHub people, or type a username"
        free="Use"
        empty="Type their GitHub username"
      />
    </Group>
  );
}

/** The people who may call it in their WhatsApp chat with you, added by number one at a time, so nobody taken off on
 * the phone comes back from a page shown before. */
function WhatsAppPeople({ name, field: f }: { name: string; field: SettingField }) {
  const act = useAct();
  const people = list(f.value);
  const label = (id: string) => f.options?.find((o) => o.value === id)?.label ?? `+${id.split('@')[0]}`;
  return (
    <>
      <Group
        header="People who can call it in your chat with them"
        footer={`In your chat with them (never a group), their messages that start with its word call it; anything sensitive waits for your OK. In their chat you can also send /${name} /allow or /${name} /deny.`}
      >
        {people.length === 0 && <Row icon={<GlyphTile icon="person" />} title="Only you can call it on WhatsApp" />}
        {people.map((id) => (
          <Row
            key={id}
            icon={<PersonMark name={label(id)} />}
            title={label(id)}
            trailing={
              <RowMenu
                label={`${label(id)} options`}
                actions={[
                  {
                    label: 'Remove',
                    icon: 'close',
                    danger: true,
                    onSelect: () =>
                      void act(
                        `/api/companions/${name}/whatsapp-deny`,
                        { person: id },
                        {
                          confirm: {
                            title: `Remove ${label(id)}?`,
                            text: 'They can’t call it until you add them again.',
                            confirm: 'Remove',
                            danger: true,
                          },
                        },
                      ),
                  },
                ]}
              />
            }
          />
        ))}
      </Group>
      <Group header="Add by number">
        <FieldRow
          label="Their number"
          placeholder="+49 170 1234567"
          button="Add"
          onSubmit={(phone) => act(`/api/companions/${name}/whatsapp-allow`, { phone })}
        />
      </Group>
    </>
  );
}

/** What the companion connects with, one group per connection (GitHub, notes; its chat apps are its channels'); values
 * are never shown: Replace sets a new one and the companion restarts with it. */
export function Secrets({ name, display }: { name: string; display: string }) {
  const query = useCompanionSecrets(name);
  const [open, setOpen] = useState<CompanionSecret | null>(null);
  if (!query.data) return <SkeletonRows count={5} />;
  const titled: [CompanionSecret['group'], string][] = [
    ['github', 'GitHub · pull request reviews'],
    ['notes', 'Notes for the agent'],
  ];
  const groups = titled
    .map(([g, title]) => ({ key: g, title, items: query.data.items.filter((s) => s.group === g) }))
    .filter((g) => g.items.length);
  if (!groups.length)
    return (
      <EmptyState icon={<Icon name="key" />} title="No secrets">
        This companion signs in with nothing of its own.
      </EmptyState>
    );
  // the missing ones first: they are what stops the companion; the optional unset ones after them
  const rank = (s: CompanionSecret) => (s.set ? 2 : s.required ? 0 : 1);
  const short = (label: string) => {
    const prefix = [`${display} · `, 'Companion · '].find((p) => label.startsWith(p));
    return (prefix ? label.slice(prefix.length) : label) || '';
  };
  return (
    <>
      {groups.map((g) => {
        const missing = g.items.filter((s) => !s.set && s.required).length;
        return (
          <Group key={g.key} header={`${g.title} · ${missing ? `${missing} to set` : 'all set'}`}>
            {[...g.items]
              .toSorted((a, b) => rank(a) - rank(b))
              .map((s) => (
                <Row
                  key={s.file}
                  icon={
                    <GlyphTile
                      icon={s.set || !s.required ? 'key' : 'alert'}
                      tone={s.set || !s.required ? undefined : 'warn'}
                    />
                  }
                  title={short(s.label) || s.file}
                  detail={
                    [s.about, s.set && s.modified ? `set ${ago(s.modified)}` : ''].filter(Boolean).join(' · ') ||
                    undefined
                  }
                  trailing={
                    <Status tone={s.set ? 'ok' : s.required ? 'warn' : 'idle'}>
                      {s.set ? 'Set' : s.required ? 'Not set' : 'Optional'}
                    </Status>
                  }
                  chevron
                  render={press(() => {
                    setOpen(s);
                  })}
                />
              ))}
          </Group>
        );
      })}
      {open && (
        <SecretSheet
          name={name}
          display={display}
          s={open}
          title={short(open.label) || open.file}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

function SecretSheet({
  name,
  display,
  s,
  title,
  onClose,
}: {
  name: string;
  display: string;
  s: CompanionSecret;
  title: string;
  onClose: () => void;
}) {
  const act = useAct();
  const [open, setOpen] = useState(true);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  return (
    <FormSheet
      open={open}
      onOpenChange={shut}
      title={title}
      submit={s.set ? 'Replace' : 'Save'}
      busy={busy}
      canSubmit={!!value}
      onSubmit={() => {
        setBusy(true);
        // a companion secret keeps no versions: replacing one loses the old value
        void act(
          `/api/companions/${name}/secret`,
          { file: s.file, value },
          s.set
            ? {
                confirm: {
                  title: `Replace ${title}?`,
                  text: `${display} restarts with the new one, and the old one is not kept.`,
                  confirm: 'Replace',
                  danger: true,
                },
              }
            : {},
        )
          .then((ok) => {
            if (ok) shut(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group footer={s.how || s.about || undefined}>
        <Row
          title={
            <TextField
              aria-label={title}
              type="password"
              autoComplete="off"
              placeholder={s.file}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
              }}
            />
          }
        />
      </Group>
    </FormSheet>
  );
}

/** Its log, following new lines, with a copy in the bar. */
export function Logs({ name }: { name: string }) {
  const logs = useCompanionLogs(name).data;
  // the log itself above its group: a list holds rows only
  return (
    <>
      {logs?.text && <Console label={`${name}’s log`}>{logs.text}</Console>}
      <Group
        header={logs?.at ? `Log · updated ${ago(logs.at)}` : 'Log'}
        footer={logs?.text ? 'Refreshes by itself.' : 'It appears once the companion has started.'}
      >
        {logs?.text ? (
          <Row
            icon={<GlyphTile icon="share" />}
            title="Copy the log"
            variant="action"
            render={press(() => void copyText(logs.text, 'Log copied'))}
          />
        ) : (
          <Row icon={<GlyphTile icon="terminal" />} title="No log yet" />
        )}
      </Group>
    </>
  );
}

/** The owner's standing instructions in two layers that never repeat each other: the companion's, for everywhere,
 * then each chat app's, for its conversations only. */
export function Instructions({ d }: { d: Companion }) {
  const saved = useCompanionInstructions(d.name).data?.instructions;
  if (!saved) return <SkeletonRows count={4} />;
  return <InstructionBoxes d={d} saved={saved} />;
}

function InstructionBoxes({ d, saved }: { d: Companion; saved: Record<string, string> }) {
  const act = useAct();
  const [text, setText] = useState(saved);
  const [editing, setEditing] = useState<string | null>(null);
  const save = (scope: string, value = text[scope] ?? '') => {
    setText((old) => ({ ...old, [scope]: value }));
    return act(`/api/companions/${d.name}/instructions`, { scope, text: value });
  };
  const apps = Object.keys(saved).filter((s): s is ChatAppId => s in CHAT_APPS);
  const everywhere = text.companion ?? '';
  const scopes: { scope: string; title: string; placeholder: string }[] = [
    { scope: 'companion', title: 'Everywhere', placeholder: 'Answer briefly. Never promise a deadline.' },
    ...apps.map((app) => ({
      scope: app,
      title: `On ${chatApp(app).name}`,
      placeholder: `Only for conversations on ${chatApp(app).name}`,
    })),
  ];
  const opened = scopes.find((s) => s.scope === editing);
  return (
    <>
      <Group
        footer={`What ${d.display} keeps in mind in every new conversation. A chat app’s adds to the companion’s; it never needs to repeat it.`}
      >
        {scopes.map((s) => {
          const here = text[s.scope] ?? '';
          return (
            <Row
              key={s.scope}
              icon={<GlyphTile icon={s.scope === 'companion' ? 'globe' : 'chat'} />}
              title={s.title}
              detail={here.trim() ? here.trim().split('\n')[0] : 'Nothing yet'}
              chevron
              render={press(() => {
                setEditing(s.scope);
              })}
            />
          );
        })}
      </Group>
      {apps.map((app) => {
        const both = overlaps(everywhere, text[app] ?? '');
        return (
          both.length > 0 && (
            <Group
              key={app}
              header={`Also in the companion’s, on ${chatApp(app).name}`}
              footer={both.map((l) => `“${l.trim()}”`).join(', ')}
            >
              <Row
                title={`Keep only on ${chatApp(app).name}`}
                variant="action"
                render={press(() => void save('companion', without(everywhere, both)))}
              />
              <Row
                title="Keep only everywhere"
                variant="action"
                render={press(() => void save(app, without(text[app] ?? '', both)))}
              />
            </Group>
          )
        );
      })}
      {opened && (
        <InstructionSheet
          key={opened.scope}
          title={opened.title}
          placeholder={opened.placeholder}
          value={text[opened.scope] ?? ''}
          onSave={(v) => save(opened.scope, v)}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function InstructionSheet({
  title,
  placeholder,
  value,
  onSave,
  onClose,
}: {
  title: string;
  placeholder: string;
  value: string;
  onSave: (v: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  return (
    <FormSheet
      open={open}
      onOpenChange={shut}
      title={title}
      submit="Save"
      busy={busy}
      canSubmit={text !== value}
      onSubmit={() => {
        setBusy(true);
        void onSave(text)
          .then((ok) => {
            if (ok) shut(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <BodyField
        aria-label={title}
        placeholder={placeholder}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}
