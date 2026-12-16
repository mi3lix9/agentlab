import { useState } from 'react';
import { useCompanionRouting, useRoutingTry } from '@/shared/api/queries';
import type { Companion, Match, NoticeKind, Routing, Rule, RuleAction, Work } from '@agentlab/core/hub-companions';
import type { ChatAppId } from '@agentlab/core/hub-parts';
import { chatApp } from '@/shared/utils/companion';
import {
  ANY,
  DO,
  NOTICE_KINDS,
  WHO,
  WORK,
  actionOf,
  channelLabel,
  destChoices,
  exampleOf,
  missing,
  postable,
  projectLabel,
  reason,
  templates,
  verdict,
  whereChoices,
  whereText,
  withMatch,
  wordsLabel,
  wordsOf,
  workLabel,
  type Choice,
  type RuleDraft,
} from '@/features/routing-rules/utils/routing';
import {
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
  BodyField,
  ChipMenu,
  FormSheet,
  GlyphTile,
  press,
  RowMenu,
  TextField,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { capitalize } from '@/shared/utils/format';

// Where its notices to you go, the rules that decide for some work, and an example to try them on. Answers always
// stay in the conversation they were asked in.

const labelOf = (options: Choice[], value: string) => options.find((o) => o.value === value)?.label ?? value;

/** Its name, or its place ("Rule 2"). */
const nameOf = (rule: Pick<Rule, 'note'>, n: number) => rule.note || `Rule ${n + 1}`;

/** A rule in one sentence: "When someone else asks for a task in Slack, send its notices to Telegram." */
function sentence(d: Companion, r: Routing, rule: RuleDraft): string {
  const m = rule.match;
  const a = rule.action;
  const who = labelOf(WHO, m.by ?? ANY);
  const when = [
    `When ${who} ${m.by === 'owner' ? 'ask' : 'asks'} for ${workLabel(m.work)}`,
    m.came_in_on && labelOf(whereChoices(r.apps), m.came_in_on),
    m.words?.length && wordsLabel(m.words),
    m.project && projectLabel(m.project),
  ]
    .filter(Boolean)
    .join(' ');
  const then =
    a.do === 'notify'
      ? `send its notices to ${labelOf(destChoices(r, true), a.to)}`
      : a.do === 'post'
        ? `post its result in ${channelLabel(d.channels, a.channel) || 'a channel'}, for your preview`
        : a.do === 'instructions'
          ? `add instructions: “${a.text.length > 48 ? `${a.text.slice(0, 48)}…` : a.text}”`
          : 'hold every post for your yes';
  return `${when}, ${then}.`;
}

const body = (rule: RuleDraft) => ({
  id: rule.id,
  match: rule.match,
  action: rule.action,
  note: rule.note.trim(),
  enabled: rule.enabled,
});

export function RoutingPage({ d }: { d: Companion }) {
  const routing = useCompanionRouting(d.name).data;
  if (!routing) return <SkeletonRows count={8} />;
  return (
    <>
      <Notices d={d} r={routing} />
      <Rules d={d} r={routing} />
      <TryIt d={d} r={routing} />
    </>
  );
}

/** Where each kind of notice goes; a pick saves. */
function Notices({ d, r }: { d: Companion; r: Routing }) {
  const act = useAct();
  return (
    <Group
      header="Notices"
      footer={`Where ${d.display} tells you things. Its answers always stay in the conversation they were asked in.`}
    >
      {(Object.keys(NOTICE_KINDS) as NoticeKind[]).map((kind) => (
        <Row
          key={kind}
          title={NOTICE_KINDS[kind].label}
          detail={NOTICE_KINDS[kind].about}
          wrap
          trailing={
            <ChipMenu
              label={`Where ${NOTICE_KINDS[kind].label.toLowerCase()} go`}
              value={r.notices[kind]}
              options={destChoices(r).map((c) => ({ value: c.value, label: capitalize(c.label) }))}
              onChange={(dest) => void act(`/api/companions/${d.name}/notice`, { kind, dest }, { quiet: true })}
            />
          }
        />
      ))}
    </Group>
  );
}

/** The rules in order: for each kind of action, the first one that is on and fits decides. */
function Rules({ d, r }: { d: Companion; r: Routing }) {
  const act = useAct();
  const [open, setOpen] = useState<RuleDraft | null>(null);
  const url = (what: string) => `/api/companions/${d.name}/${what}`;
  const blank: RuleDraft = { match: {}, action: { do: 'notify', to: 'home' }, note: '', enabled: true };
  const save = (rule: RuleDraft, quiet = true) => act(url('rule'), body(rule), { quiet });
  const step = (id: string, up: boolean) => act(url('rule-move'), up ? { id, up } : { id }, { quiet: true });
  const remove = (rule: Rule, n: number) =>
    act(
      url('rule-delete'),
      { id: rule.id },
      {
        confirm: {
          title: `Delete ${rule.note ? `“${rule.note}”` : `rule ${n + 1}`}?`,
          text: 'It stops applying at once.',
          confirm: 'Delete',
          danger: true,
        },
      },
    );
  const opened = r.rules.find((x) => x.id === open?.id);
  return (
    <>
      <Group header="Rules" footer="For some work, something else happens. The first rule that is on and fits decides.">
        {r.rules.map((rule, n) => (
          <Row
            key={rule.id}
            icon={<GlyphTile icon="filter" tone={rule.enabled ? 'accent' : undefined} />}
            title={nameOf(rule, n)}
            detail={sentence(d, r, rule)}
            wrap
            trailing={!rule.enabled && <Status tone="idle">Off</Status>}
            accessory={
              <RowMenu
                label={`${nameOf(rule, n)} options`}
                actions={[
                  {
                    label: 'Edit',
                    icon: 'edit',
                    onSelect: () => {
                      setOpen(rule);
                    },
                  },
                  {
                    label: 'Duplicate',
                    icon: 'plus',
                    onSelect: () =>
                      void save({ ...rule, id: undefined, note: rule.note && `${rule.note} (copy)` }, false),
                  },
                  { label: 'Move up', icon: 'up', disabled: n === 0, onSelect: () => void step(rule.id, true) },
                  {
                    label: 'Move down',
                    icon: 'down',
                    disabled: n === r.rules.length - 1,
                    onSelect: () => void step(rule.id, false),
                  },
                  {
                    label: rule.enabled ? 'Turn off' : 'Turn on',
                    icon: rule.enabled ? 'pause' : 'play',
                    onSelect: () => void save({ ...rule, enabled: !rule.enabled }),
                  },
                  { label: 'Delete', icon: 'trash', danger: true, onSelect: () => void remove(rule, n) },
                ]}
              />
            }
            render={press(() => {
              setOpen(rule);
            })}
          />
        ))}
        {r.broken.map((b) => (
          <Row
            key={b.id}
            icon={<GlyphTile icon="alert" tone="warn" />}
            title={b.note || 'A rule'}
            detail={`Left out: ${b.why}`}
            wrap
            trailing={
              <RowMenu
                label={`${b.note || 'Rule'} options`}
                actions={[
                  {
                    label: 'Delete',
                    icon: 'trash',
                    danger: true,
                    onSelect: () => void act(url('rule-delete'), { id: b.id }),
                  },
                ]}
              />
            }
          />
        ))}
        <Row
          icon={<GlyphTile icon="plus" />}
          title="Add a rule"
          variant="action"
          render={press(() => {
            setOpen(blank);
          })}
        />
      </Group>
      {r.rules.length === 0 && r.broken.length === 0 && (
        <Group header="Start from one" footer="No rules yet: every notice goes where Notices says.">
          {templates(r, d.channels).map((t) => (
            <Row
              key={t.title}
              icon={<GlyphTile icon="plus" />}
              title={t.title}
              detail={sentence(d, r, t.rule)}
              wrap
              render={press(() => void save(t.rule, false))}
            />
          ))}
        </Group>
      )}
      {open && (
        <RuleSheet
          key={open.id ?? 'new'}
          d={d}
          r={r}
          rule={open}
          onSave={(rule) => save(rule, false)}
          onDelete={opened ? () => void remove(opened, r.rules.indexOf(opened)) : undefined}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

/** What the rule does right now to work like it, and why: the hub's dry run with the rule as it is shown. */
function Verdict({ d, r, rule }: { d: Companion; r: Routing; rule: RuleDraft }) {
  const lacking = missing(rule.action);
  const tried = useRoutingTry(d.name, { ...exampleOf(rule.match, r.home), rule: lacking ? undefined : rule });
  const v = lacking
    ? { tone: 'idle' as const, text: `${lacking} to finish it.` }
    : !tried.data
      ? { tone: 'idle' as const, text: tried.isError ? 'Couldn’t check it right now.' : 'Checking…' }
      : verdict(rule, tried.data, r.rules, (id) => channelLabel(d.channels, id));
  return (
    <Row
      icon={
        <GlyphTile
          icon={v.tone === 'ok' ? 'check' : v.tone === 'warn' ? 'alert' : 'info'}
          tone={v.tone === 'idle' ? undefined : v.tone}
        />
      }
      title={v.text}
      wrap
    />
  );
}

/** One rule in a sheet: when it applies, what it does, what it does right now, its name and whether it is on. */
function RuleSheet({
  d,
  r,
  rule,
  onSave,
  onDelete,
  onClose,
}: {
  d: Companion;
  r: Routing;
  rule: RuleDraft;
  onSave: (rule: RuleDraft) => Promise<boolean>;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [x, setX] = useState(rule);
  const [busy, setBusy] = useState(false);
  const m = x.match;
  const a = x.action;
  const channels = postable(d.channels);
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  const setMatch = (match: Match) => {
    setX({ ...x, match });
  };
  const setAction = (action: RuleAction) => {
    setX({ ...x, action });
  };
  const work = m.work ?? [];
  const toggleWork = (w: Work) => {
    setMatch(withMatch(m, 'work', work.includes(w) ? work.filter((k) => k !== w) : [...work, w]));
  };
  const chip = <V extends string>(label: string, value: V, options: Choice<V>[], set: (v: V) => void) => (
    <ChipMenu
      label={label}
      value={value}
      options={options.map((o) => ({ value: o.value, label: capitalize(o.label) }))}
      onChange={set}
    />
  );
  return (
    <FormSheet
      open={open}
      onOpenChange={shut}
      title={rule.id ? 'Edit rule' : 'New rule'}
      submit={rule.id ? 'Save' : 'Add'}
      busy={busy}
      canSubmit={!missing(a)}
      onSubmit={() => {
        setBusy(true);
        void onSave(x)
          .then((ok) => {
            if (ok) shut(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group header="When">
        <Row
          title="Who asks"
          trailing={chip('Who asks', m.by ?? ANY, WHO, (v) => {
            setMatch(withMatch(m, 'by', v));
          })}
        />
        <Row
          title="Where it came in"
          trailing={chip('Where it came in', m.came_in_on ?? ANY, whereChoices(r.apps), (v) => {
            setMatch(withMatch(m, 'came_in_on', v as Match['came_in_on']));
          })}
        />
        <Row
          title="Words"
          trailing={
            <TextField
              aria-label="Words in the request"
              placeholder="invoice, receipt"
              defaultValue={m.words?.join(', ') ?? ''}
              autoCapitalize="off"
              onChange={(e) => {
                setMatch(withMatch(m, 'words', wordsOf(e.target.value)));
              }}
            />
          }
        />
        <Row
          title="Folder"
          trailing={
            <TextField
              aria-label="Project folder"
              placeholder="/workspace/app"
              value={m.project ?? ''}
              autoCapitalize="off"
              onChange={(e) => {
                setMatch(withMatch(m, 'project', e.target.value.trim()));
              }}
            />
          }
        />
      </Group>
      <Group header="For" footer={work.length ? undefined : 'Nothing picked: any kind of work.'}>
        {WORK.map((w) => (
          <Row
            key={w.value}
            title={capitalize(w.label)}
            detail={w.about}
            trailing={work.includes(w.value) ? <Icon name="check" /> : undefined}
            render={press(() => {
              toggleWork(w.value);
            })}
          />
        ))}
      </Group>
      <Group header="Then">
        <Row
          title="It"
          trailing={chip('What it does', a.do, DO, (v) => {
            setAction(actionOf(v, a, channels[0]?.value));
          })}
        />
        {a.do === 'notify' && (
          <Row
            title="Notices go to"
            trailing={chip('Where its notices go', a.to, destChoices(r, true), (v) => {
              setAction({ do: 'notify', to: v });
            })}
          />
        )}
        {a.do === 'post' &&
          (channels.length ? (
            <Row
              title="In"
              trailing={chip(
                'Which channel',
                a.channel,
                channels.some((c) => c.value === a.channel)
                  ? channels
                  : [
                      ...channels,
                      { value: a.channel, label: channelLabel(d.channels, a.channel) || 'a channel', about: '' },
                    ],
                (v) => {
                  setAction({ do: 'post', channel: v });
                },
              )}
            />
          ) : (
            <Row
              icon={<GlyphTile icon="alert" tone="warn" />}
              title="It isn’t in a channel yet"
              detail="Add it to one first"
            />
          ))}
      </Group>
      {a.do === 'instructions' && (
        <BodyField
          aria-label="Its instructions"
          placeholder="Answer in German."
          value={a.text}
          onChange={(e) => {
            setAction({ do: 'instructions', text: e.target.value });
          }}
        />
      )}
      <Group header="Right now">
        <Verdict d={d} r={r} rule={x} />
      </Group>
      <Group>
        <Row
          title="Name"
          trailing={
            <TextField
              aria-label="Name"
              placeholder="Optional"
              value={x.note}
              onChange={(e) => {
                setX({ ...x, note: e.target.value });
              }}
            />
          }
        />
        <SwitchRow
          title="On"
          checked={x.enabled}
          onCheckedChange={(on) => {
            setX({ ...x, enabled: on });
          }}
        />
      </Group>
      {onDelete && (
        <Group>
          <Row
            title="Delete rule"
            variant="destructive"
            render={press(() => {
              shut(false);
              onDelete();
            })}
          />
        </Group>
      )}
    </FormSheet>
  );
}

type Asker = 'owner' | 'person' | 'access';

const ASKERS: Choice<Asker>[] = [
  { value: 'person', label: 'someone else', about: 'A colleague, or anyone who is not you' },
  { value: 'owner', label: 'you', about: 'You asked for it yourself' },
  { value: 'access', label: 'someone with access', about: 'A person you gave access' },
];

/** An example piece of work, and where each kind of notice about it would go right now and why. */
function TryIt({ d, r }: { d: Companion; r: Routing }) {
  const [work, setWork] = useState<Work>('task');
  const [by, setBy] = useState<Asker>('person');
  const [origin, setOrigin] = useState<ChatAppId>(r.home); // '': from the hub
  const [words, setWords] = useState('');
  const [project, setProject] = useState('');
  const tried = useRoutingTry(d.name, {
    origin,
    work,
    by: by === 'owner' ? 'owner' : 'person',
    access: by !== 'person',
    project,
    text: words,
    kind: 'approval',
  });
  const origins = [
    ...r.apps.map((a) => ({ value: a, label: `In ${chatApp(a).name}` })),
    { value: '', label: 'From the hub' },
  ];
  return (
    <>
      <Group header="Try it" footer="Shape an example: where each notice about it would go right now, and why.">
        <Row
          title="Work"
          trailing={
            <ChipMenu
              label="What kind of work"
              value={work}
              options={WORK.map((w) => ({ value: w.value, label: capitalize(w.label) }))}
              onChange={setWork}
            />
          }
        />
        <Row
          title="Asked by"
          trailing={
            <ChipMenu
              label="Who asked"
              value={by}
              options={ASKERS.map((w) => ({ value: w.value, label: capitalize(w.label) }))}
              onChange={setBy}
            />
          }
        />
        <Row
          title="Came in"
          trailing={<ChipMenu label="Where it came in" value={origin} options={origins} onChange={setOrigin} />}
        />
        <Row
          title="Saying"
          trailing={
            <TextField
              aria-label="Words in the request"
              placeholder="Please pay the invoice"
              value={words}
              onChange={(e) => {
                setWords(e.target.value);
              }}
            />
          }
        />
        <Row
          title="Folder"
          trailing={
            <TextField
              aria-label="Project folder"
              placeholder="/workspace/app"
              value={project}
              autoCapitalize="off"
              onChange={(e) => {
                setProject(e.target.value);
              }}
            />
          }
        />
      </Group>
      <Group header="Its notices would go" footer={tried.isError ? 'Couldn’t check it right now.' : undefined}>
        {(Object.keys(NOTICE_KINDS) as NoticeKind[]).map((kind) => {
          const w = tried.data?.notices[kind];
          return (
            <Row
              key={kind}
              title={NOTICE_KINDS[kind].label}
              detail={w && tried.data ? reason(w, tried.data.first.notify, r.rules, kind) : undefined}
              value={w ? capitalize(whereText(w)) : '…'}
              wrap
            />
          );
        })}
      </Group>
    </>
  );
}
