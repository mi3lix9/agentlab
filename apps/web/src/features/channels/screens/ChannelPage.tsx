import { useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useChannels } from '@/shared/api/queries';
import type { ChannelAttach, ChannelSecret, ChannelsPage, MyChannel } from '@agentlab/core/hub-system';
import { attachLine, canPause, canResume, lifeLine, lifePill, showsLinking } from '@/shared/utils/channels';
import { plural } from '@/shared/utils/format';
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  GlyphTile,
  page as pageLink,
  press,
  Screen,
  StatusPart,
  TextField,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { AttachSheet, MoveSheet, SecretSheet } from './channelSheets';
import { LinkChannel } from './LinkWhatsApp';

const BACK = { label: 'Channels', to: '/channels' };

/** The channel's name, edited where it shows: saved on Enter or when the field loses focus. */
function NameRow({ c }: { c: MyChannel }) {
  const act = useAct();
  const [text, setText] = useState(c.label);
  // Escape puts the name back and leaves the field; its blur must not save what was typed
  const kept = useRef(false);
  const save = () => {
    if (kept.current) {
      kept.current = false;
      return;
    }
    const label = text.trim();
    if (!label || label === c.label) {
      setText(c.label);
      return;
    }
    void act(`/api/channels/${c.id}/label`, { label }).then((ok) => {
      if (!ok) setText(c.label);
    });
  };
  return (
    <Row
      title={
        <TextField
          aria-label="Name"
          value={text}
          enterKeyHint="done"
          autoCapitalize="words"
          onChange={(e) => {
            setText(e.target.value);
          }}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              setText(c.label);
              kept.current = true;
              e.currentTarget.blur();
            }
          }}
        />
      }
    />
  );
}

type Sheet = { kind: 'attach'; a?: ChannelAttach } | { kind: 'move' } | null;

function Channel({ page, c, onAsked }: { page: ChannelsPage; c: MyChannel; onAsked: () => void }) {
  const act = useAct();
  const navigate = useNavigate();
  const [sheet, setSheet] = useState<Sheet>(null);
  // the last sheet stays drawn while it slides away
  const [shown, setShown] = useState<Exclude<Sheet, null>>({ kind: 'attach' });
  const [secret, setSecret] = useState<ChannelSecret | null>(null);
  const open = (s: Exclude<Sheet, null>) => {
    setShown(s);
    setSheet(s);
  };
  const close = (o: boolean) => {
    if (!o) setSheet(null);
  };
  const app = page.apps.find((a) => a.id === c.app);
  // a bot channel holds one companion; one on your own account holds several, each called by its words
  const bot = !c.shared;
  const url = `/api/channels/${c.id}`;
  const going = c.state === 'removing' || c.state === 'removed';
  const [word, tone] = lifePill(c.state);
  const one = c.attach[0];
  const others = page.companions.filter((p) => p.name !== one?.companion);
  const free = c.takesMore ? page.companions.filter((p) => !c.attach.some((a) => a.companion === p.name)) : [];
  const companionAction = bot
    ? one
      ? others.length > 0 && {
          label: 'Connect to another companion…',
          icon: 'link',
          onSelect: () => {
            open({ kind: 'move' });
          },
        }
      : {
          label: 'Attach a companion',
          icon: 'plus',
          onSelect: () => {
            open({ kind: 'attach' });
          },
        }
    : free.length > 0 && {
        label: 'Attach a companion',
        icon: 'plus',
        onSelect: () => {
          open({ kind: 'attach' });
        },
      };
  const remove = () => {
    void act(
      `${url}/remove`,
      {},
      {
        confirm: {
          title: `Remove ${c.label}?`,
          text: 'Its companions stop listening there; its tokens are kept in the archive.',
          confirm: 'Remove',
          danger: true,
        },
      },
    ).then((ok) => {
      if (ok) void navigate(BACK.to, { replace: true });
    });
  };
  return (
    <Screen
      title={c.label}
      back={BACK}
      status={
        <>
          <Status tone={tone} live={c.state === 'connecting'} toned={c.state !== 'live'}>
            {word}
          </Status>
          <StatusPart>{app?.name ?? c.app}</StatusPart>
          {c.retries > 0 && <StatusPart>{plural(c.retries, 'retry', 'retries')}</StatusPart>}
        </>
      }
      menu={companionAction ? [companionAction] : undefined}
    >
      {!page.reachable && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="warn" />}
            title="Your channels service isn’t answering"
            detail="Its state shows once it is back."
            wrap
          />
        </Group>
      )}
      {lifeLine(c) && c.state !== 'live' && (
        <Group>
          <Row icon={<GlyphTile icon="info" tone={tone === 'bad' ? 'bad' : 'warn'} />} title={lifeLine(c)} wrap />
        </Group>
      )}
      <Group header="Name" footer="Shown in every list of your channels.">
        <NameRow key={c.label} c={c} />
      </Group>
      {showsLinking(c, app) && <LinkChannel c={c} onAsked={onAsked} />}
      <Group
        header="Companions"
        footer={
          bot
            ? `One companion per bot. For another companion on ${app?.name ?? 'this app'}, add a channel with a bot of its own.`
            : 'Your companions share this account; each answers where it is called by its trigger words.'
        }
      >
        {c.attach.map((a) => (
          <Row
            key={a.companion}
            icon={<GlyphTile icon="bot" />}
            title={a.name && a.name !== a.display ? `${a.display} · ${a.name}` : a.display}
            detail={
              [
                bot ? 'Mentions, DMs, replies' : attachLine(a),
                a.access.length ? `${plural(a.access.length, 'other person', 'other people')} can give it work` : '',
              ]
                .filter(Boolean)
                .join(' · ') || undefined
            }
            chevron
            render={press(() => {
              open({ kind: 'attach', a });
            })}
          />
        ))}
        {companionAction && (
          <Row
            icon={<GlyphTile icon={companionAction.icon} />}
            title={companionAction.label}
            variant="action"
            wrap
            render={press(companionAction.onSelect)}
          />
        )}
        {c.attach.length === 0 && !companionAction && (
          <Row icon={<GlyphTile icon="bot" />} title="No companion of yours is on channels yet" wrap />
        )}
      </Group>
      {c.secrets.length > 0 && (
        <Group header="Tokens">
          {c.secrets.map((s) => (
            <Row
              key={s.file}
              icon={<GlyphTile icon="key" tone={s.required && !s.set ? 'warn' : undefined} />}
              title={s.label}
              value={s.set ? 'Set' : s.required ? 'Not set' : 'Optional'}
              chevron
              render={press(() => {
                setSecret(s);
              })}
            />
          ))}
        </Group>
      )}
      {!going && (
        <Group>
          {canPause(c.state) && (
            <Row
              icon={<GlyphTile icon="pause" />}
              title="Pause"
              variant="action"
              render={press(() => void act(`${url}/pause`))}
            />
          )}
          {canResume(c.state) && (
            <Row
              icon={<GlyphTile icon="play" />}
              title="Resume"
              variant="action"
              render={press(() => void act(`${url}/resume`))}
            />
          )}
          {c.state !== null && (
            <Row
              icon={<GlyphTile icon="restart" />}
              title="Restart"
              variant="action"
              render={press(() => void act(`${url}/restart`))}
            />
          )}
          <Row title={`Remove ${c.label}`} variant="destructive" render={press(remove)} />
        </Group>
      )}
      <AttachSheet
        key={shown.kind === 'attach' ? (shown.a?.companion ?? 'new') : 'move'}
        c={c}
        page={page}
        editing={shown.kind === 'attach' ? shown.a : undefined}
        open={sheet?.kind === 'attach'}
        onOpenChange={close}
      />
      <MoveSheet c={c} page={page} open={sheet?.kind === 'move'} onOpenChange={close} />
      <SecretSheet
        key={secret?.file ?? 'none'}
        c={c}
        s={secret}
        onOpenChange={(o) => {
          if (!o) setSecret(null);
        }}
      />
    </Screen>
  );
}

/** One of your channels: its state and name, WhatsApp's linking, the companions on it, its tokens, and its controls. */
export default function ChannelPage() {
  const { id = '' } = useParams();
  const [asked, setAsked] = useState(false);
  const query = useChannels(asked);
  const data = query.data;
  const c = data?.mine.find((x) => x.id === id);
  if (data && c)
    return (
      <Channel
        page={data}
        c={c}
        onAsked={() => {
          setAsked(true);
        }}
      />
    );
  return (
    <Screen title="Channel" back={BACK}>
      {query.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Couldn’t load your channels">
          {query.error.message}
        </EmptyState>
      ) : data ? (
        <EmptyState
          icon={<Icon name="chat" />}
          title="This channel is gone"
          action={
            <Button variant="gray" render={pageLink(BACK.to)}>
              All channels
            </Button>
          }
        />
      ) : (
        <SkeletonRows count={6} />
      )}
    </Screen>
  );
}
