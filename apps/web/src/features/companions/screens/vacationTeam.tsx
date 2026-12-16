import { useState } from 'react';
import type { Companion, TeamDigest, TeamRow } from '@agentlab/core/hub-companions';
import {
  VACATION_CHANNELS,
  VACATION_DIGEST_TIME,
  VACATION_MATTERS,
  VACATION_MATTERS_MAX,
  VACATION_ROUTES,
  VACATION_ROUTES_MAX,
  VACATION_TEAM,
} from '@agentlab/core/vacation-rules';
import {
  BodyField,
  EmptyState,
  FormSheet,
  GlyphTile,
  Group,
  Icon,
  Inline,
  PersonMark,
  page,
  PickerSheet,
  press,
  Row,
  RowMenu,
  Stack,
  Status,
  Text,
  TextField,
  type Tone,
} from '@agentlab/ui';
import { authorsOf, type Link } from '@/features/companions/utils/settings';
import {
  GITHUB_LOGIN,
  loginOf,
  owners,
  suggest,
  withGithub,
  withoutGithub,
} from '@/features/companions/utils/teamLink';
import { useAct } from '@/shared/hooks/act';
import { useChannelsRefresh } from '@/shared/api/queries';
import { dayLabel, timeOfDay } from '@/shared/utils/format';
import { chatApp } from '@/shared/utils/companion';

// Vacation mode's team on a companion's page: who it keeps moving, the goals it judges their work against, and what it did
// (reminders sent and held, the team's progress, the digest the person gets). How often and when it nudges is built in.

const url = (d: Companion) => `/api/companions/${d.name}/settings`;

/** A text saved in a sheet that sits above the keyboard: the instructions for what matters. */
export function TextSheet({
  d,
  field,
  title,
  label,
  placeholder,
  value,
  onClose,
}: {
  d: Companion;
  field: string;
  title: string;
  label: string;
  placeholder: string;
  value: string;
  onClose: () => void;
}) {
  const act = useAct();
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
      canSubmit={text.trim() !== value}
      onSubmit={() => {
        setBusy(true);
        void act(url(d), { key: field, value: text.trim() })
          .then((ok) => {
            if (ok) shut(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <BodyField
        aria-label={label}
        placeholder={placeholder}
        maxLength={{ [VACATION_MATTERS]: VACATION_MATTERS_MAX, [VACATION_ROUTES]: VACATION_ROUTES_MAX }[field]}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}

/** The people the companion keeps moving: each with what is missing for it to see their work, and Add from the People list. */
function Team({ d }: { d: Companion }) {
  const act = useAct();
  const [adding, setAdding] = useState(false);
  const field = d.settings?.find((f) => f.key === VACATION_TEAM);
  const team = d.vacation?.team ?? [];
  const options = (field?.options ?? []).filter((o) => chatApp(field?.app_of?.[o.value] || d.app).workspace);
  const byId = Object.fromEntries(options.map((o) => [o.value, o]));
  const ids = team.map((m) => m.id);
  const set = (next: string[]) => void act(url(d), { key: VACATION_TEAM, value: next });
  const [linking, setLinking] = useState('');
  const person = team.find((m) => m.id === linking);
  return (
    <Group
      header="Your team"
      footer={`${d.display} watches their Linear and GitHub work while you are away and leaves alone whoever is moving. Tap a person to link their GitHub name, so it can see their pull requests (the same link as under Reviews).`}
    >
      {team.map((m) => {
        const label = byId[m.id]?.label ?? m.id;
        return (
          <Row
            key={m.id}
            icon={<PersonMark name={label} src={byId[m.id]?.avatar} />}
            title={label}
            detail={
              <Inline gap="sm">
                {m.missing.includes('github') ? (
                  <Status tone="info">Link GitHub</Status>
                ) : (
                  <Status tone="ok">{`GitHub: ${m.github.join(', ')}`}</Status>
                )}
              </Inline>
            }
            render={press(() => {
              setLinking(m.id);
            })}
            trailing={
              <RowMenu
                label={`${label} options`}
                actions={[
                  {
                    label: m.missing.includes('github') ? 'Link GitHub' : 'Change GitHub',
                    icon: 'branch',
                    onSelect: () => {
                      setLinking(m.id);
                    },
                  },
                  {
                    label: 'Remove',
                    icon: 'close',
                    danger: true,
                    onSelect: () => {
                      set(ids.filter((p) => p !== m.id));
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
        title={team.length ? 'Add a teammate' : 'Pick your team'}
        variant="action"
        disabled={!options.length}
        render={press(() => {
          setAdding(true);
        })}
      />
      <PickerSheet
        open={adding}
        onOpenChange={setAdding}
        title="Your team"
        values={ids}
        items={options.map((o) => ({ value: o.value, label: o.label, avatar: o.avatar ?? '', person: true }))}
        onPick={(id) => {
          set(ids.includes(id) ? ids.filter((p) => p !== id) : [...ids, id]);
        }}
        placeholder="Search people"
        empty="Nobody matches"
      />
      {person && (
        <GithubSheet
          key={person.id}
          d={d}
          who={{ value: person.id, label: byId[person.id]?.label ?? person.id }}
          current={person.github}
          onClose={() => {
            setLinking('');
          }}
        />
      )}
    </Group>
  );
}

/** A teammate's GitHub name, saved to the pairs the Reviews link keeps (one setting): typed, or picked from the names the
 * companion already knows (pull request authors and the repositories' people) that nobody else is linked to. */
function GithubSheet({
  d,
  who,
  current,
  onClose,
}: {
  d: Companion;
  who: { value: string; label: string };
  current: string[];
  onClose: () => void;
}) {
  const act = useAct();
  const [open, setOpen] = useState(true);
  const [typed, setTyped] = useState(current[0] ?? '');
  const [busy, setBusy] = useState(false);
  const field = d.settings?.find((f) => f.key === 'github_people');
  const pairs = Array.isArray(field?.value) ? (field.value as Link[]) : [];
  const known = [...authorsOf(d).map((a) => ({ login: a.login, avatar: a.avatar })), ...(d.pulls?.github.people ?? [])];
  const options = suggest(who, known, pairs);
  const login = loginOf(typed);
  const holder = owners(pairs).get(login.toLowerCase());
  const taken = holder !== undefined && holder !== who.value;
  const valid = GITHUB_LOGIN.test(login);
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  const save = (next: Link[]) => {
    setBusy(true);
    void act(`/api/companions/${d.name}/settings`, { key: 'github_people', value: next })
      .then((ok) => {
        if (ok) shut(false);
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <FormSheet
      open={open}
      onOpenChange={shut}
      title="GitHub"
      submit="Save"
      busy={busy}
      canSubmit={valid && !taken && login !== (current[0] ?? '')}
      onSubmit={() => {
        save(withGithub(pairs, who.value, login));
      }}
    >
      <Stack gap="section">
        <Group
          header={who.label}
          footer={
            taken
              ? `${login} is already linked to ${field?.options?.find((o) => o.value === holder)?.label ?? 'someone else'}.`
              : undefined
          }
        >
          <Row
            title={
              <TextField
                aria-label={`GitHub username for ${who.label}`}
                placeholder="GitHub username"
                value={typed}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setTyped(e.target.value);
                }}
              />
            }
          />
        </Group>
        {options.length > 0 && (
          <Group header={options.some((o) => o.likely) ? 'Looks like them' : 'Names it knows'}>
            {options.map((o) => (
              <Row
                key={o.login}
                icon={<PersonMark name={o.login} src={o.avatar || undefined} />}
                title={o.login}
                detail={o.likely ? `Probably ${who.label}` : undefined}
                trailing={login.toLowerCase() === o.login.toLowerCase() ? <Icon name="check" /> : undefined}
                render={press(() => {
                  setTyped(o.login);
                })}
              />
            ))}
          </Group>
        )}
        {current.length > 0 && (
          <Row
            title="Unlink"
            variant="action"
            render={press(() => {
              save(withoutGithub(pairs, who.value));
            })}
          />
        )}
      </Stack>
    </FormSheet>
  );
}

/** The channels whose posts it takes as posts to the team: the ones it is in, picked from the same list as "Where it answers". */
function TeamChannels({ d }: { d: Companion }) {
  const act = useAct();
  const [adding, setAdding] = useState(false);
  const picked = d.vacation?.channels ?? [];
  const all = (d.channels ?? []).filter((c) => chatApp(c.app ?? d.app).workspace);
  const [looking, lookAgain] = useChannelsRefresh(d.name, all);
  const labelOf = (id: string) => {
    const c = all.find((x) => x.id === id);
    return c ? `#${c.name}` : 'A channel it is not in';
  };
  const set = (next: string[]) => void act(url(d), { key: VACATION_CHANNELS, value: next });
  return (
    <Group
      header="Team channels"
      footer={`${d.display} takes a post in these channels that is not a reply, whether or not it names anyone, and hands it to the right person: it tags them in the thread with a short reason, or looks into it first if it is technical. Replies in a thread follow the usual rules. It must be a member of the channel; a channel you turned off under Where it answers stays quiet.`}
    >
      {picked.map((id) => (
        <Row
          key={id}
          icon={<GlyphTile icon="chat" />}
          title={labelOf(id)}
          trailing={
            <RowMenu
              label={`${labelOf(id)} options`}
              actions={[
                {
                  label: 'Remove',
                  icon: 'close',
                  danger: true,
                  onSelect: () => {
                    set(picked.filter((p) => p !== id));
                  },
                },
              ]}
            />
          }
        />
      ))}
      <Row
        icon={<GlyphTile icon="plus" />}
        title={picked.length ? 'Add a channel' : 'Pick the team channels'}
        variant="action"
        disabled={!all.some((c) => c.member)}
        render={press(() => {
          setAdding(true);
        })}
      />
      {!all.some((c) => c.member) && (
        <Row icon={<GlyphTile icon="info" />} title="Not in any channel yet" detail={`/invite @${d.display} in one`} />
      )}
      <PickerSheet
        open={adding}
        onOpenChange={setAdding}
        title="Team channels"
        values={picked}
        items={all.filter((c) => c.member).map((c) => ({ value: c.id, label: `#${c.name}` }))}
        onPick={(id) => {
          set(picked.includes(id) ? picked.filter((p) => p !== id) : [...picked, id]);
        }}
        placeholder="Search channels"
        empty={looking ? 'Looking for new channels…' : 'Nothing matches'}
        onMiss={lookAgain}
      />
    </Group>
  );
}

/** The team and the goals its work is judged against, with the notes you added to them in reply to the digest; how often and when it nudges is built in, not set here. */
export function TeamSettings({ d, notes }: { d: Companion; notes: string[] }) {
  const v = d.vacation;
  const [writing, setWriting] = useState(false);
  const [routing, setRouting] = useState(false);
  if (!v) return null;
  return (
    <>
      <Team d={d} />
      <Group
        header="Goals and criteria"
        footer={`${d.display} leaves alone whoever is clearly moving toward these. It reminds someone only when their work has stalled against them, or of a broken main or a blocker: at most one message a person a day, in their working hours, never the same reminder twice, and a teammate can reply snooze to pause them for 3 days.`}
      >
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Goals"
          detail={v.matters || 'None: only urgent things'}
          chevron
          wrap
          render={press(() => {
            setWriting(true);
          })}
        />
      </Group>
      <TeamChannels d={d} />
      <Group
        header="Who handles what"
        footer={`For a post to the team that is not for your developers (operations, records, customers). ${d.display} decides who a post is for from what that channel's history shows and from the post itself; this is its hint for the people outside your dev team.`}
      >
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Hand-offs"
          detail={v.routes || 'None: the channel’s history'}
          chevron
          wrap
          render={press(() => {
            setRouting(true);
          })}
        />
      </Group>
      {routing && (
        <TextSheet
          d={d}
          field={VACATION_ROUTES}
          title="Who handles what"
          label="Who outside your dev team handles what"
          placeholder={`Sam (<@U0000000001>): operations: tree records, stakeholders, landowner fixes. Alex (<@U0000000002>): customers and billing. (${d.display} hands those posts to them.)`}
          value={v.routes ?? ''}
          onClose={() => {
            setRouting(false);
          }}
        />
      )}
      {notes.length > 0 && (
        <Group
          header="Your notes"
          footer={`What you replied to the digest. ${d.display} reads them next to your goals, in the team looks and the next digest, until vacation mode ends.`}
        >
          {notes.map((n, i) => (
            <Row key={`${i}:${n}`} icon={<GlyphTile icon="edit" />} title={n} wrap />
          ))}
        </Group>
      )}
      {writing && (
        <TextSheet
          d={d}
          field={VACATION_MATTERS}
          title="Goals and criteria"
          label="Goals and criteria while you are away"
          placeholder={`The release on the 20th must not slip. Payments work comes first. Reviews should not wait more than two days. (${d.display} judges the team's work against this.)`}
          value={v.matters ?? ''}
          onClose={() => {
            setWriting(false);
          }}
        />
      )}
    </>
  );
}

const KIND: Record<TeamRow['kind'], { word: string; tone: Tone; icon: string }> = {
  nudged: { word: 'Reminded', tone: 'ok', icon: 'send' },
  held: { word: 'Held back', tone: 'idle', icon: 'eye' },
  snoozed: { word: 'Asked for quiet', tone: 'info', icon: 'clock' },
  report: { word: 'Progress', tone: 'info', icon: 'branch' },
  note: { word: 'Your note', tone: 'info', icon: 'edit' },
};

/** What the team watch did, newest first, by day, and what the next digest is written from. */
export function TeamActivity({ d, rows, digest }: { d: Companion; rows: TeamRow[]; digest: TeamDigest }) {
  const act = useAct();
  const empty = !rows.length;
  const days: [string, TeamRow[]][] = [];
  for (const r of rows) {
    const label = dayLabel(r.at);
    const last = days.at(-1);
    if (last?.[0] === label) last[1].push(r);
    else days.push([label, [r]]);
  }
  return (
    <>
      <Group
        header="Daily digest"
        footer={`${d.display} sends you one short digest a day, at the time above (your time): what got done, who was reminded, how your goals stand and what needs you. Reply to it to leave a note. Below is what the next one is written from: the last day.`}
      >
        <Row
          title={
            <TextField
              aria-label="Digest time"
              type="time"
              value={d.vacation?.digestTime ?? ''}
              onChange={(e) => {
                if (e.target.value) void act(url(d), { key: VACATION_DIGEST_TIME, value: e.target.value });
              }}
            />
          }
        />
        {digest.lines.length || digest.nudged || digest.held ? (
          <Row
            icon={<GlyphTile icon="calendar" />}
            title={`${digest.nudged} reminder${digest.nudged === 1 ? '' : 's'} sent`}
            detail={
              <Stack gap="tight">
                {digest.held > 0 && (
                  <Text variant="footnote" tone="muted">
                    {`${digest.held} held back by your rules`}
                  </Text>
                )}
                {digest.lines.map((l) => (
                  <Text key={l} variant="footnote" tone="muted">
                    {l}
                  </Text>
                ))}
              </Stack>
            }
            wrap
          />
        ) : (
          <Row
            icon={<GlyphTile icon="calendar" />}
            title="Nothing yet"
            detail="No reminders or team progress in the last day"
            wrap
          />
        )}
      </Group>
      {empty ? (
        <EmptyState icon={<Icon name="people" />} title="The team is quiet">
          {`When ${d.display} looks at your team's work, what it reminded people of shows up here.`}
        </EmptyState>
      ) : (
        days.map(([label, list]) => (
          <Group key={label} header={`Team · ${label}`}>
            {list.map((r) => {
              const k = KIND[r.kind];
              return (
                <Row
                  key={r.id}
                  icon={<GlyphTile icon={k.icon} tone={k.tone === 'idle' ? undefined : k.tone} />}
                  title={r.kind === 'note' ? 'You' : r.who || 'Team'}
                  detail={
                    <Stack gap="tight">
                      <Inline gap="sm">
                        <Status tone={r.urgent ? 'bad' : k.tone}>
                          {r.urgent ? `Urgent ${k.word.toLowerCase()}` : k.word}
                        </Status>
                        <Text variant="footnote" tone="muted">
                          {timeOfDay(r.at)}
                        </Text>
                      </Inline>
                      {r.text
                        .split('\n')
                        .filter(Boolean)
                        .map((line, i) => (
                          <Text key={`${i}:${line}`} variant="footnote" tone="muted">
                            {line}
                          </Text>
                        ))}
                      {r.matters && (
                        <Text variant="footnote" tone="muted">
                          {`Because: ${r.matters}`}
                        </Text>
                      )}
                      {r.why && (
                        <Text variant="footnote" tone="muted">
                          {r.why}
                        </Text>
                      )}
                    </Stack>
                  }
                  wrap
                  render={r.task ? page(`/companions/${d.name}/cases/${encodeURIComponent(r.task)}`) : undefined}
                />
              );
            })}
          </Group>
        ))
      )}
    </>
  );
}
