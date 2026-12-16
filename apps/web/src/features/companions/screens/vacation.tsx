import { useState } from 'react';
import { useCompanion, useNav, useVacation } from '@/shared/api/queries';
import type { Companion, VacationInfo, VacationRow, VacationStatus } from '@agentlab/core/hub-companions';
import { PLACE_DMS, VACATION_NOTE, VACATION_OFF, VACATION_ON, VACATION_UNTIL } from '@agentlab/core/vacation-rules';
import { SEARCH_FROM, placeOn, placesOf, withPlace } from '@/features/companions/utils/places';
import { dayLabel, dayMonth, dateLabel, timeOfDay } from '@/shared/utils/format';
import {
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  Inline,
  link,
  page,
  press,
  Row,
  SearchField,
  SkeletonRows,
  Stack,
  Status,
  SwitchRow,
  Text,
  useNow,
  TextField,
  type Tone,
} from '@agentlab/ui';
import { chatApp } from '@/shared/utils/companion';
import { TeamActivity, TeamSettings, TextSheet } from './vacationTeam';
import { useAct } from '@/shared/hooks/act';

// Vacation mode on a companion's page: the switch (also on its overview), when it ends, where it answers, a note for it,
// and the list of what came in while it was on and what became of each message.

const url = (d: Companion) => `/api/companions/${d.name}/settings`;

/** An epoch time as a day input's value (the reader's own day). */
const dayOf = (t: number) => {
  const x = new Date(t);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/** Where it ends: 12 am on the day they are back (their zone, as the setting stores the day), or the exact moment an
 * earlier release saved; '' without an end. */
const endLine = ({ until, day }: Pick<VacationInfo, 'until' | 'day'>) =>
  day ? `12 am, ${dayMonth(day)}` : until ? dateLabel(until) : '';

/** "On until Dec 20" (a phone's line is short: the 12 am is in the Back on section), or "On until you turn it off"
 * without an end, for the switch's line. */
export const onLine = ({ until, day }: Pick<VacationInfo, 'until' | 'day'>) =>
  day ? `On until ${dayMonth(day)}` : until ? `On until ${dateLabel(until)}` : 'On until you turn it off';

/** The switch, saved at once; asked in `asked` until the companion's page says the same. A refusal (no user token, a
 * channel it is not in) is said by the hub and the switch goes back. */
function useSwitch(d: Companion) {
  const act = useAct();
  const saved = !!d.vacation?.on;
  const [asked, setAsked] = useState<{ was: boolean; on: boolean } | null>(null);
  const on = asked?.was === saved ? asked.on : saved;
  const set = (next: boolean) => {
    setAsked({ was: saved, on: next });
    void act(url(d), { key: VACATION_ON, value: next }).then((ok) => {
      if (!ok) setAsked(null);
    });
  };
  return { on, set };
}

/** The quick switch on the companion's overview, and the way to its page. */
export function VacationSwitch({ d }: { d: Companion }) {
  const v = d.vacation;
  const { on, set } = useSwitch(d);
  const data = useVacation(d.name, !!v);
  if (!v) return null;
  const holding = data.data?.counts.holding ?? 0;
  return (
    <Group header="Vacation mode" footer={v.can === false ? v.why : undefined}>
      <SwitchRow
        title="Vacation mode"
        detail={on ? onLine(v) : `Off. ${d.display} answers for you while it is on`}
        checked={on}
        disabled={v.can === false && !on}
        onCheckedChange={set}
      />
      <Row
        icon={<GlyphTile icon="calendar" />}
        title="Settings and activity"
        detail="Where it answers, a note, what came in"
        value={holding ? `${holding} need you` : undefined}
        chevron
        render={page(`/companions/${d.name}/vacation`)}
      />
    </Group>
  );
}

/** The chip for Needs you and the overview: on, until when, opening the page. Nothing when it is off. */
export function VacationChip({ d }: { d: Companion }) {
  if (!d.vacation?.on) return null;
  return (
    <Group>
      <Row
        icon={<GlyphTile icon="calendar" tone="accent" />}
        title={`Vacation mode ${onLine(d.vacation).replace(/^On/, 'on')}`}
        detail={d.mine ? `${d.display} answers for you` : undefined}
        chevron={d.mine}
        render={d.mine ? page(`/companions/${d.name}/vacation`) : undefined}
      />
    </Group>
  );
}

const STATUS: Record<VacationStatus, { word: string; tone: Tone; icon: string }> = {
  working: { word: 'Working on it', tone: 'info', icon: 'clock' },
  sent: { word: 'Sent', tone: 'ok', icon: 'send' },
  holding: { word: 'Needs you', tone: 'warn', icon: 'edit' },
  failed: { word: 'Not sent', tone: 'bad', icon: 'alert' },
  left: { word: 'Left alone', tone: 'idle', icon: 'eye' },
};

function Activity({ d, rows }: { d: Companion; rows: VacationRow[] }) {
  if (!rows.length)
    return (
      <EmptyState icon={<Icon name="calendar" />} title="Nothing came in yet">
        {`Messages that reach you in the places you chose show up here, with what ${d.display} did about each.`}
      </EmptyState>
    );
  const days: [string, VacationRow[]][] = [];
  for (const r of rows) {
    const label = dayLabel(r.at);
    const last = days.at(-1);
    if (last?.[0] === label) last[1].push(r);
    else days.push([label, [r]]);
  }
  return (
    <>
      {days.map(([label, list]) => (
        <Group key={label} header={label}>
          {list.map((r) => {
            const s = STATUS[r.status];
            return (
              <Row
                key={r.id}
                icon={<GlyphTile icon={s.icon} tone={s.tone === 'idle' ? undefined : s.tone} />}
                title={`${r.who} · ${r.where}`}
                detail={
                  <Stack gap="tight">
                    <Inline gap="sm">
                      <Status tone={s.tone}>{s.word}</Status>
                      <Text variant="footnote" tone="muted">
                        {timeOfDay(r.at)}
                      </Text>
                    </Inline>
                    <Text variant="footnote" tone="muted">
                      {r.asked}
                    </Text>
                    {r.said && (
                      <Text variant="footnote" tone="muted">
                        {`${d.display}: ${r.said}`}
                      </Text>
                    )}
                    {r.note && (
                      <Text variant="footnote" tone="muted">
                        {r.note}
                      </Text>
                    )}
                  </Stack>
                }
                wrap
                render={
                  r.task
                    ? page(`/companions/${d.name}/cases/${encodeURIComponent(r.task)}`)
                    : r.link
                      ? link(r.link)
                      : undefined
                }
              />
            );
          })}
        </Group>
      ))}
    </>
  );
}

/** Where it answers: on everywhere, direct messages first and then each channel it is in by name, each with its switch to
 * turn it off; the channels it is not in sit collapsed below, without switches. */
function Places({ d }: { d: Companion }) {
  const act = useAct();
  const off = d.vacation?.off ?? [];
  const all = (d.channels ?? []).filter((c) => chatApp(c.app ?? d.app).workspace);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const { inIt, notIn } = placesOf(all, q);
  const toggle = (id: string, on: boolean) => void act(url(d), { key: VACATION_OFF, value: withPlace(off, id, on) });
  const quiet = q.trim() !== '' && !inIt.length && !notIn.length;
  return (
    <>
      <Group
        header="Where it answers"
        footer={`${d.display} answers in direct messages and in every channel it is in, now or later, unless you turn the place off. It answers only what is for you: a direct message, a group chat with you, or a channel message that names you or replies to you in a thread, or a post in one of your team channels. In a channel it answers in that thread, as itself.`}
      >
        {all.length > SEARCH_FROM && (
          <Row
            title={
              <SearchField
                aria-label="Search channels"
                placeholder="Search channels"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                }}
              />
            }
          />
        )}
        {q.trim() === '' && (
          <SwitchRow
            title="Direct messages"
            detail="And group chats with you"
            checked={placeOn(off, PLACE_DMS)}
            onCheckedChange={(on) => {
              toggle(PLACE_DMS, on);
            }}
          />
        )}
        {inIt.map((c) => (
          <SwitchRow
            key={c.id}
            title={`#${c.name}`}
            checked={placeOn(off, c.id)}
            onCheckedChange={(on) => {
              toggle(c.id, on);
            }}
          />
        ))}
        {!all.some((c) => c.member) && (
          <Row
            icon={<GlyphTile icon="info" />}
            title="Not in any channel yet"
            detail={`/invite @${d.display} in one`}
          />
        )}
        {quiet && <Row title="No channel matches" detail={`Nothing is called “${q.trim()}”`} wrap />}
      </Group>
      {notIn.length > 0 && (
        <Group
          footer={
            open
              ? `${d.display} can only answer where it is a member: /invite @${d.display} in a channel and it shows up above, on.`
              : undefined
          }
        >
          <Row
            title={`Not in ${notIn.length} ${notIn.length === 1 ? 'channel' : 'channels'}`}
            value={open ? 'Hide' : 'Show'}
            chevron
            render={press(() => {
              setOpen(!open);
            })}
          />
          {open &&
            notIn.map((c) => (
              <Row key={c.id} icon={<GlyphTile icon="eye" />} title={`#${c.name}`} detail="Not a member" />
            ))}
        </Group>
      )}
    </>
  );
}

/** `/companions/<name>/vacation`: the switch, when it ends, where it answers, the note, and what came in. */
export function VacationPage({ d }: { d: Companion }) {
  const act = useAct();
  const read = useVacation(d.name);
  const now = useNow(60_000);
  const v = d.vacation;
  const { on, set } = useSwitch(d);
  const [noting, setNoting] = useState(false);
  if (!v)
    return (
      <EmptyState
        icon={<Icon name="info" />}
        title="Not on this companion"
      >{`${d.display} is not on Slack, which vacation mode needs.`}</EmptyState>
    );
  const saveDay = (day: string) => void act(url(d), { key: VACATION_UNTIL, value: day });
  const tomorrow = dayOf(new Date(now).setDate(new Date(now).getDate() + 1));
  return (
    <>
      <Group
        footer={
          v.can === false
            ? v.why
            : `While it is on, ${d.display} answers what reaches you in Slack, as itself and marked as for you. A quick check reads each reply first, and it goes straight out. Only a sensitive matter (money, a contract, HR, legal, security, something personal) comes to you to approve, in Slack and in Needs you, and the sender is told meanwhile that you are away.`
        }
      >
        <SwitchRow
          title="Vacation mode"
          detail={on ? onLine(v) : 'Off'}
          checked={on}
          disabled={v.can === false && !on}
          onCheckedChange={set}
        />
      </Group>
      <Group
        header="Back on"
        footer="Vacation mode switches itself off at 12 am on that day, your time, and you get a summary."
      >
        <Row
          title={
            <TextField
              aria-label="Vacation ends"
              type="date"
              value={v.day}
              min={tomorrow}
              onChange={(e) => {
                saveDay(e.target.value);
              }}
            />
          }
        />
        {v.until && (
          <Row
            title="No end date"
            variant="action"
            detail={`Now until ${endLine(v)}`}
            render={press(() => {
              saveDay('');
            })}
          />
        )}
      </Group>
      <Places d={d} />
      <Group
        header="Note"
        footer={`What ${d.display} should know while you are away: where you are, who takes urgent things, what not to promise.`}
      >
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Note for it"
          detail={v.note ? undefined : 'None'}
          value={v.note || undefined}
          chevron
          wrap
          render={press(() => {
            setNoting(true);
          })}
        />
      </Group>
      {noting && (
        <TextSheet
          d={d}
          field={VACATION_NOTE}
          title="Note"
          label="Note for the companion"
          placeholder={`Away until Monday. Urgent things go to Sam. Do not promise dates. (${d.display} uses this when it answers.)`}
          value={v.note ?? ''}
          onClose={() => {
            setNoting(false);
          }}
        />
      )}
      <TeamSettings d={d} notes={read.data?.notes ?? []} />
      {read.data ? <Activity d={d} rows={read.data.rows} /> : <SkeletonRows count={3} />}
      {read.data && <TeamActivity d={d} rows={read.data.team} digest={read.data.digest} />}
    </>
  );
}

function ChipFor({ name }: { name: string }) {
  const read = useCompanion(name);
  return read.data ? <VacationChip d={read.data} /> : null;
}

/** A chip for each of the viewer's own companions that has vacation mode on: Needs you's reminder that it is answering. */
export function VacationChips() {
  const nav = useNav().data;
  const names = (nav?.agents ?? []).filter((a) => a.mine).flatMap((a) => a.companions.map((c) => c.name));
  return (
    <>
      {names.map((n) => (
        <ChipFor key={n} name={n} />
      ))}
    </>
  );
}
