import { useState } from 'react';
import { useParams } from 'react-router';
import { useChannelFeature, useCompanionAction } from '@/shared/api/actions';
import { useCompanion } from '@/shared/api/queries';
import { isDownish } from '@agentlab/core/channel-rules';
import type { ChannelFeature } from '@agentlab/core/hub-companions';
import { CHANNEL_STATE, chatApp } from '@/shared/utils/companion';
import { useRestart } from '@/shared/utils/restarting';
import { ago } from '@/shared/utils/format';
import { AppTile } from '@/shared/components/AppTile';
import {
  ConfirmDialog,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
  GlyphTile,
  Inline,
  link,
  page,
  press,
  QuickActions,
  Qr,
  Screen,
  StatusPart,
  TextField,
  say,
  sayError,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

interface Ask {
  what: string;
  body: Record<string, unknown>;
  title: string;
  text: string;
  yes: string;
  done: string;
  destructive?: boolean;
}

/** A feature with a word to set (a trigger word): the field saves on Enter or when it loses focus. */
function WordFeature({ f, onSave }: { f: ChannelFeature; onSave: (value: string) => void }) {
  const [text, setText] = useState(typeof f.value === 'string' ? f.value : '');
  const save = () => {
    if (text.trim() && text !== f.value) onSave(text.trim());
  };
  return (
    <Row
      title={f.label}
      detail={f.help}
      wrap
      trailing={
        <TextField
          aria-label={f.label}
          value={text}
          enterKeyHint="done"
          onChange={(e) => {
            setText(e.target.value);
          }}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
      }
    />
  );
}

/** One channel: where it stands, what it can do (each feature a switch at the row's end), and taking it off. */
export default function Channel() {
  const { name: companion = '', app = '' } = useParams();
  const read = useCompanion(companion);
  const feature = useChannelFeature(companion);
  const act = useCompanionAction(companion);
  const [ask, setAsk] = useState<Ask | null>(null);
  const d = read.data;
  const a = d?.apps.find((x) => x.id === app);
  const info = chatApp(app);
  const back = { label: 'Channels', to: '/channels' };
  const confirmAct = useAct();
  const { state: restarting, begin } = useRestart(`companion:${companion}`, d?.state === 'live', d?.since ?? 0);
  const restart = async () => {
    const ok = await confirmAct(
      `/api/companions/${companion}/restart`,
      {},
      {
        confirm: {
          title: `Restart ${d?.display ?? companion}?`,
          text: 'Running tasks continue in T3 and are picked up again.',
          confirm: 'Restart',
        },
      },
    );
    if (ok) begin();
  };

  if (read.isError || (d && !a))
    return (
      <Screen title={info.name} back={back}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't find this channel">
          {read.error?.message ?? `${d?.display ?? 'The companion'} isn't on ${info.name}.`}
        </EmptyState>
      </Screen>
    );
  if (!d || !a)
    return (
      <Screen title={info.name} back={back}>
        <SkeletonRows count={6} />
      </Screen>
    );

  const [label, tone] = CHANNEL_STATE[a.state];
  // its channel on this app, where it is set up and linked
  const channel = d.listensOn?.find((c) => c.app === a.id);
  const onChannel = channel ? `/channels/${channel.id}` : '/channels';
  const word = a.features.find((f) => f.type === 'text'); // the word that calls it (WhatsApp)
  const set = (f: ChannelFeature, value: unknown, word: string) => {
    const was = f.value;
    feature(a.id, f.key, value).then(
      () => say(word, { undo: () => feature(a.id, f.key, was) }),
      (e: unknown) => sayError(e),
    );
  };
  const run = ({ what, body, done: said }: Ask) => {
    act(what, body).then(
      () => say(said),
      (e: unknown) => sayError(e),
    );
  };

  return (
    <Screen
      title={`${d.display} on ${a.name}`}
      back={back}
      status={
        <>
          <Status tone={tone} live={a.state === 'connecting'} toned={a.state !== 'live'}>
            {label}
          </Status>
          {a.since && <StatusPart>{`since ${ago(a.since)}`}</StatusPart>}
        </>
      }
    >
      {a.detail && a.state !== 'live' && !(a.state === 'pairing' && info.pairing === 'bot') && (
        <Group>
          <Row icon={<GlyphTile icon="info" tone={tone === 'bad' ? 'bad' : 'warn'} />} title={a.detail} wrap />
        </Group>
      )}
      {a.state === 'unconfigured' && (
        <Group>
          <Row icon={<GlyphTile icon="gear" />} title="Set up its channel" variant="action" render={page(onChannel)} />
        </Group>
      )}
      {a.state === 'pairing' && info.pairing === 'device' && (
        <Group>
          <Row
            icon={<GlyphTile icon="link" />}
            title="Link your phone on its channel"
            variant="action"
            render={page(onChannel)}
          />
        </Group>
      )}
      {a.state === 'pairing' && info.pairing === 'bot' && (
        <>
          {a.link && (
            <Inline justify="center">
              <Qr text={a.link} size={200} label={`${info.name} link to ${d.display}`} />
            </Inline>
          )}
          <Group>
            <Row
              icon={<GlyphTile icon="info" tone="warn" />}
              title={a.detail || `Open your bot and press Start: until then ${d.display} can't write to you there.`}
              detail={a.detail ? undefined : 'On a phone, scan the code or open the link.'}
              wrap
            />
            {a.link && <Row icon={<GlyphTile icon="chat" />} title="Open the bot" chevron render={link(a.link)} />}
          </Group>
        </>
      )}
      {isDownish(a.state) && (
        <Group>
          <Row
            icon={<GlyphTile icon="restart" />}
            title={
              restarting === 'restarting'
                ? 'Restarting…'
                : restarting === 'down'
                  ? 'Still down: restart again'
                  : `Restart ${d.display}`
            }
            variant="action"
            loading={restarting === 'restarting'}
            render={press(() => void restart())}
          />
        </Group>
      )}
      {a.state === 'live' && info.pairing === 'device' && (
        <Group footer="Only you can call it.">
          <Row
            icon={<GlyphTile icon="chat" />}
            title="Message yourself"
            detail={`Or start a message with ${typeof word?.value === 'string' ? word.value : 'its word'} in any chat`}
            chevron={!!a.link}
            render={a.link ? link(a.link) : undefined}
          />
        </Group>
      )}
      {a.state === 'live' && (
        <QuickActions
          aria-label="Do"
          actions={[
            { label: 'Open chat', icon: 'chat', href: a.link || undefined, disabled: !a.link },
            {
              label: 'Test',
              icon: 'send',
              onClick: () => {
                run({ what: 'test', body: { app: a.id }, title: '', text: '', yes: '', done: 'Test sent' });
              },
            },
          ]}
        />
      )}
      {a.features.length > 0 ? (
        <Group header="Features" footer={`What ${d.display} does on ${a.name}. Changes apply at once.`}>
          {a.features.map((f) =>
            f.type === 'bool' ? (
              <SwitchRow
                key={f.key}
                title={f.label}
                detail={f.help}
                checked={f.value === true}
                onCheckedChange={(on) => {
                  set(f, on, `${f.label} ${on ? 'on' : 'off'}`);
                }}
              />
            ) : (
              <WordFeature
                key={f.key}
                f={f}
                onSave={(value) => {
                  set(f, value, `${f.label} saved`);
                }}
              />
            ),
          )}
        </Group>
      ) : (
        <Group>
          <Row icon={<GlyphTile icon="sparkle" />} title="No features to set" detail={`${info.name} has none yet.`} />
        </Group>
      )}
      <Group header="About">
        <Row icon={<AppTile app={a.id} />} title={info.name} detail={info.about} wrap />
        <Row
          icon={<GlyphTile icon="home" />}
          title="Home"
          value={a.home ? 'Yes' : 'No'}
          detail="Where what belongs to no conversation reaches you"
        />
      </Group>
      <Group header="Advanced">
        {!a.home && a.state === 'live' && (
          <Row
            icon={<GlyphTile icon="home" />}
            title="Make home"
            variant="action"
            render={press(() => {
              setAsk({
                what: 'home',
                body: { app: a.id },
                title: `Make ${a.name} home?`,
                text: 'What belongs to no conversation reaches you there.',
                yes: 'Make home',
                done: `${a.name} is home`,
              });
            })}
          />
        )}
        <Row
          icon={<GlyphTile icon={a.paused ? 'play' : 'pause'} />}
          title={a.paused ? 'Turn on' : 'Pause'}
          variant="action"
          render={press(() => {
            setAsk(
              a.paused
                ? {
                    what: 'pause',
                    body: { app: a.id, paused: false },
                    title: `Turn ${a.name} on?`,
                    text: `${d.display} restarts with it (about a minute).`,
                    yes: 'Turn on',
                    done: `Turning ${a.name} on`,
                  }
                : {
                    what: 'pause',
                    body: { app: a.id, paused: true },
                    title: `Pause ${a.name}?`,
                    text: `${d.display} restarts without reading or sending anything there until you turn it on.`,
                    yes: 'Pause',
                    done: `Pausing ${a.name}`,
                  },
            );
          })}
        />
      </Group>
      <ConfirmDialog
        open={ask !== null}
        title={ask?.title ?? ''}
        text={ask?.text ?? ''}
        confirmLabel={ask?.yes ?? 'OK'}
        destructive={ask?.destructive}
        onAnswer={(yes) => {
          const was = ask;
          setAsk(null);
          if (yes && was) run(was);
        }}
      />
    </Screen>
  );
}
