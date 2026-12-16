import { useState } from 'react';
import { useCompanion } from '@/shared/api/queries';
import type { ChannelApp, ChannelAttach, ChannelSecret, ChannelsPage, MyChannel } from '@agentlab/core/hub-system';
import { MAX_TRIGGERS, triggerProblem } from '@agentlab/core/channel-rules';
import { accessOf, accountOf, peopleOn, personId, triggersOf } from '@/shared/utils/channels';
import { AppTile } from '@/shared/components/AppTile';
import {
  Group,
  Icon,
  Row,
  SwitchRow,
  FormSheet,
  GlyphTile,
  PeopleField,
  PickerSheet,
  press,
  TextField,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

/** What having a channel of an app means: a bot of its own, or your own account shared by several. */
export const accountLine = (app: ChannelApp | undefined) =>
  accountOf(app) === 'bot'
    ? 'A bot of its own: one companion, called by @mention, DM or reply.'
    : 'Your own account: companions share it, each called by its trigger words.';

/** A refusal, said by the fields it is about. */
const Problem = ({ text }: { text: string }) =>
  text ? (
    <Group>
      <Row icon={<GlyphTile icon="alert" tone="bad" />} title={text} wrap />
    </Group>
  ) : null;

const field = (label: string, value: string, set: (v: string) => void, extra: object = {}) => (
  <TextField
    aria-label={label}
    value={value}
    autoCapitalize="off"
    autoCorrect="off"
    spellCheck={false}
    onChange={(e) => {
      set(e.target.value);
    }}
    {...extra}
  />
);

/** A new channel: an app the registry knows, and the name it goes by ("Work Slack"). */
export function AddChannelSheet({
  apps,
  open,
  onOpenChange,
}: {
  apps: ChannelApp[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const [app, setApp] = useState(apps[0]?.id ?? '');
  const [label, setLabel] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = apps.find((a) => a.id === app);
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Add a channel"
      submit={chosen ? `Add ${chosen.name}` : 'Add'}
      canSubmit={!!chosen}
      busy={busy}
      onSubmit={() => {
        setBusy(true);
        void act('/api/channels', { app, label: label.trim() }, { refused: setProblem })
          .then((ok) => {
            if (!ok) return;
            setLabel('');
            onOpenChange(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group header="App">
        {apps.map((a) => (
          <Row
            key={a.id}
            icon={<AppTile app={a.id} />}
            title={a.name}
            detail={accountLine(a)}
            wrap
            trailing={a.id === app ? <Icon name="check" /> : undefined}
            aria-current={a.id === app ? 'true' : undefined}
            render={press(() => {
              setApp(a.id);
              setProblem('');
            })}
          />
        ))}
      </Group>
      <Group header="Name" footer="What you call it in lists: Work Slack, Family WhatsApp.">
        <Row
          title="Name"
          trailing={field(
            'Name',
            label,
            (v) => {
              setLabel(v);
              setProblem('');
            },
            { placeholder: chosen?.name ?? '', enterKeyHint: 'done', autoCapitalize: 'words' },
          )}
        />
      </Group>
      <Problem text={problem} />
    </FormSheet>
  );
}

/** One of a channel's tokens: pasted here, kept private; how to get it, under the field. */
export function SecretSheet({
  c,
  s,
  onOpenChange,
}: {
  c: MyChannel;
  s: ChannelSecret | null;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <FormSheet
      open={!!s}
      onOpenChange={onOpenChange}
      title={s?.label ?? 'Token'}
      submit="Save"
      canSubmit={!!value.trim()}
      busy={busy}
      onSubmit={() => {
        if (!s) return;
        setBusy(true);
        void act(`/api/channels/${c.id}/secret`, { file: s.file, value }, { refused: setProblem })
          .then((ok) => {
            if (!ok) return;
            setValue('');
            onOpenChange(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group footer={s?.how}>
        <Row
          title={s?.set ? 'New value' : 'Value'}
          trailing={field(
            s?.label ?? 'Value',
            value,
            (v) => {
              setValue(v);
              setProblem('');
            },
            { type: 'password', enterKeyHint: 'done' },
          )}
        />
      </Group>
      <Problem text={problem} />
    </FormSheet>
  );
}

/**
 * A companion on a channel: which (a new one), its name there and who else may give it work, picked from the app's
 * people. On your own account (WhatsApp) also whether it gets what calls nobody, and its trigger words; a bot's one
 * companion is always called by mention, DM or reply, so it has neither. A clash with another companion's words is
 * refused and said under the fields.
 */
export function AttachSheet({
  c,
  page,
  editing,
  open,
  onOpenChange,
}: {
  c: MyChannel;
  page: ChannelsPage;
  editing?: ChannelAttach;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const app = page.apps.find((a) => a.id === c.app);
  // a bot channel's companion is addressed by @mention, DM or reply, never a trigger word
  const bot = !c.shared;
  const free = page.companions.filter((p) => !c.attach.some((a) => a.companion === p.name));
  const [companion, setCompanion] = useState(editing?.companion ?? free[0]?.name ?? '');
  const display = page.companions.find((p) => p.name === companion)?.display ?? editing?.display ?? '';
  const [name, setName] = useState(editing?.name ?? '');
  const [isDefault, setDefault] = useState(editing?.default ?? false);
  const [triggers, setTriggers] = useState(editing?.triggers.join(' ') ?? '');
  const [access, setAccess] = useState<string[]>(editing?.access ?? []);
  const [typed, setTyped] = useState(editing?.access.join(', ') ?? '');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const people = peopleOn(useCompanion(companion).data, c.app);
  const ids = personId(c.app, app?.name ?? c.app);
  const words = bot ? [] : triggersOf(triggers);
  const own = triggerProblem(words);
  const changed = (set: (v: string) => void) => (v: string) => {
    set(v);
    setProblem('');
  };
  const detach = () => {
    void act(
      `/api/channels/${c.id}/detach`,
      { companion },
      {
        confirm: {
          title: `Detach ${display}?`,
          text: `${display} stops listening on ${c.label}.`,
          confirm: 'Detach',
          danger: true,
        },
      },
    ).then((ok) => {
      if (ok) onOpenChange(false);
    });
  };
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? `${editing.display} on ${c.label}` : 'Attach a companion'}
      submit={editing ? 'Save' : 'Attach'}
      canSubmit={!!companion && !own}
      busy={busy}
      onSubmit={() => {
        setBusy(true);
        void act(
          `/api/channels/${c.id}/attach`,
          {
            companion,
            name: name.trim(),
            default: bot || isDefault,
            triggers: words,
            access: people.length ? access : accessOf(typed),
          },
          { refused: setProblem },
        )
          .then((ok) => {
            if (ok) onOpenChange(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      {!editing && (
        <Group header="Companion" footer={free.length ? undefined : `Every companion of yours is on ${c.label}.`}>
          {free.map((p) => (
            <Row
              key={p.name}
              icon={<GlyphTile icon="bot" />}
              title={p.display}
              trailing={p.name === companion ? <Icon name="check" /> : undefined}
              aria-current={p.name === companion ? 'true' : undefined}
              render={press(() => {
                setCompanion(p.name);
                setAccess([]);
                setProblem('');
              })}
            />
          ))}
        </Group>
      )}
      {companion && (
        <>
          <Group
            footer={
              bot
                ? `${c.label} is a bot: ${display} answers whoever @mentions it, writes to it or replies to it.`
                : undefined
            }
          >
            <Row title="Name" trailing={field('Name here', name, changed(setName), { placeholder: display })} />
            {!bot && (
              <SwitchRow
                title="Default here"
                detail="It answers what calls no companion by name"
                checked={isDefault}
                onCheckedChange={(on) => {
                  setDefault(on);
                  setProblem('');
                }}
              />
            )}
          </Group>
          {!bot && (
            <Group
              header="Trigger words"
              footer={own || `Up to ${String(MAX_TRIGGERS)}, each a / and a word: /helper /h`}
            >
              <Row title={field('Trigger words', triggers, changed(setTriggers), { placeholder: '/helper /h' })} />
            </Group>
          )}
          {people.length > 0 ? (
            <PeopleField
              label="Who else can give it work"
              people={people}
              picked={access}
              onChange={(v) => {
                setAccess(v);
                setProblem('');
              }}
              placeholder={`Search ${app?.name ?? ''} people`}
              note={access.length ? undefined : 'Only you, for now.'}
            />
          ) : (
            <Group header="Who else can give it work" footer={`${ids.how} Separate several with commas.`}>
              <Row
                title={field(ids.label, typed, changed(setTyped), {
                  placeholder: ids.placeholder,
                  inputMode: ids.inputMode,
                })}
              />
            </Group>
          )}
          <Problem text={problem} />
          {editing && (
            <Group>
              <Row title={`Detach ${editing.display}`} variant="destructive" render={press(detach)} />
            </Group>
          )}
        </>
      )}
    </FormSheet>
  );
}

/** A bot channel to another of your companions: the one picked replaces the one there. */
export function MoveSheet({
  c,
  page,
  open,
  onOpenChange,
}: {
  c: MyChannel;
  page: ChannelsPage;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const now = c.attach[0];
  const others = page.companions.filter((p) => p.name !== now?.companion);
  return (
    <PickerSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Connect to another companion"
      items={others.map((p) => ({ value: p.name, label: p.display }))}
      onPick={(name) => {
        const to = others.find((p) => p.name === name);
        if (!to) return;
        void act(
          `/api/channels/${c.id}/move`,
          { companion: to.name },
          {
            confirm: {
              title: `Connect ${c.label} to ${to.display}?`,
              text: now
                ? `${to.display} answers on ${c.label} instead of ${now.display}, who stops listening there.`
                : `${to.display} answers on ${c.label}.`,
              confirm: 'Connect',
            },
          },
        );
      }}
      empty="No other companion of yours is on channels yet"
    />
  );
}
