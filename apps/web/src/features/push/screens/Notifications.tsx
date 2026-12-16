import { useEffect, useState } from 'react';
import { canPush, installed, onIos, pushing, startPush, stopPush } from '@/features/push/api/push';
import { useNotifications } from '@/shared/api/queries';
import type { AlertKind } from '@agentlab/core/host';
import type { Notifications as Data } from '@agentlab/core/hub-system';
import { exact, plural } from '@/shared/utils/format';
import {
  useWide,
  ChipMenu,
  FormSheet,
  GlyphTile,
  link,
  press,
  Qr,
  Screen,
  Stack,
  TextField,
  say,
  sayError,
  Button,
  EmptyState,
  Footnote,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';
import { EventGroup } from '@/shared/components/events';

const back = { label: 'System', to: '/system' };
const APP_STORE = 'https://apps.apple.com/app/bark-customed-notifications/id1403753865';

const ALERTS: readonly [AlertKind, string][] = [
  ['memory', 'Memory pressure'],
  ['autoheal', 'Auto-restarts'],
  ['services', 'Services down'],
  ['watchdog', 'This machine restarted'],
  ['storage', 'Disk filling up'],
];

/** Pings on the phone: web push on this device, and the iPhone linked through Bark. */
export default function Notifications() {
  const read = useNotifications();
  const d = read.data;
  return (
    <Screen
      title="Notifications"
      back={back}
      width="readable"
      status={
        d?.configured && d.settings.deviceKey ? (
          <Status tone={!d.barkUp ? 'bad' : d.settings.reregister || d.settings.muted ? 'warn' : 'ok'}>
            {!d.barkUp
              ? 'Push server down'
              : d.settings.reregister
                ? 'No push token'
                : d.settings.muted
                  ? 'Muted'
                  : `Watching ${d.watching} of ${plural(d.agents, 'agent')}`}
          </Status>
        ) : undefined
      }
    >
      <PushHere />
      {!d ? (
        read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read notifications">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )
      ) : !d.configured ? (
        <Group
          header="iPhone"
          footer="An admin turns them on with [hub] bark_port in cluster.toml; then everyone links their own iPhone here."
        >
          <Row icon={<GlyphTile icon="bell" />} title="Phone pushes are off" />
        </Group>
      ) : d.settings.deviceKey ? (
        <Linked d={d} />
      ) : (
        <Linking d={d} />
      )}
      {d?.alerts && <HomelabAlerts alerts={d.alerts} />}
      {d && <EventGroup header="Recent pushes" events={d.recent} />}
    </Screen>
  );
}

/** Web push on this device: one notification per case, never the message; a tap opens it. On an iPhone only the hub
 * opened from the Home Screen gets them. */
function PushHere() {
  const [on, setOn] = useState<boolean | null>(null);
  const able = canPush() && !(onIos() && !installed());
  useEffect(() => {
    if (able)
      void pushing().then(setOn, () => {
        setOn(false);
      });
  }, [able]);
  const toggle = async () => {
    try {
      say(on ? await stopPush() : await startPush());
      setOn(!on);
    } catch (e) {
      sayError(e);
    }
  };
  return (
    <Group
      header="On this device"
      footer={
        able
          ? 'One per case, replaced as it changes: who and where, never the message. A tap opens the decision.'
          : onIos()
            ? 'On an iPhone, add the hub to your Home Screen (Share, then Add to Home Screen) and turn them on there.'
            : 'This browser can’t show notifications for the hub. Slack or Telegram tell you instead.'
      }
    >
      {able ? (
        <SwitchRow
          icon={<GlyphTile icon="bell" />}
          title="Notify me here"
          checked={!!on}
          disabled={on === null}
          onCheckedChange={() => void toggle()}
        />
      ) : (
        <Row icon={<GlyphTile icon="bell" />} title="Not in this browser" />
      )}
    </Group>
  );
}

function Linked({ d }: { d: Data }) {
  const act = useAct();
  const s = d.settings;
  const [pasting, setPasting] = useState(false);
  const [key, setKey] = useState('');
  const minutes = [...new Set([2, 5, 10, 15, 30, 60, s.minMinutes])].toSorted((a, b) => a - b);
  return (
    <>
      <Group
        header="iPhone"
        footer={
          s.reregister
            ? `Open Bark, allow notifications, then add this server again and send a test. Pushes have been on hold since ${exact(s.reregister.at)}; they go again once a test arrives.`
            : `Linked for ${d.person}: pings about your agents go to this phone only.`
        }
      >
        <Row
          icon={<GlyphTile icon={d.barkUp ? 'check' : 'alert'} tone={d.barkUp ? 'ok' : 'bad'} />}
          title={d.barkUp ? 'Push server running' : 'Push server not answering'}
        />
        {s.reregister && (
          <Row
            icon={<GlyphTile icon="alert" tone="warn" />}
            title="No push token"
            detail="Allow notifications in Bark"
          />
        )}
        <SwitchRow
          icon={<GlyphTile icon="bell" />}
          title="Mute"
          checked={s.muted}
          onCheckedChange={() => void act('/api/notify/mute')}
        />
        <Row
          icon={<GlyphTile icon="clock" />}
          title="“Done” after"
          trailing={
            <ChipMenu
              label="“Done” after"
              value={String(s.minMinutes)}
              options={minutes.map((m) => ({ value: String(m), label: plural(m, 'minute') }))}
              onChange={(v) => void act('/api/notify/minutes', { minutes: v })}
            />
          }
        />
        <Row
          icon={<GlyphTile icon="send" />}
          title="Send a test"
          variant="action"
          render={press(() => void act('/api/notify/test'))}
        />
      </Group>
      <Group
        header="Encryption"
        footer="Pushes pass through Apple; with this on, Apple sees only scrambled text. In Bark: Settings, Push encryption, enter these, save. Leave the IV empty."
      >
        <SwitchRow
          icon={<GlyphTile icon="shield" />}
          title="Encrypt pushes"
          checked={s.encrypt}
          onCheckedChange={() => void act('/api/notify/encrypt')}
        />
        <Row title="Algorithm" value="AES128 · CBC · pkcs7" />
        <Row title="Key" value={s.encKey} chevron render={press(() => void copyText(s.encKey, 'Key copied'))} />
        <Row
          title="Use Bark’s own key…"
          variant="action"
          render={press(() => {
            setKey('');
            setPasting(true);
          })}
        />
      </Group>
      <Group>
        <Row
          title="Unlink this iPhone"
          variant="destructive"
          render={press(() => {
            void act(
              '/api/notify/unlink',
              {},
              {
                confirm: {
                  title: 'Unlink this iPhone?',
                  text: 'Nothing is sent until you link one again.',
                  confirm: 'Unlink',
                  danger: true,
                },
              },
            );
          })}
        />
      </Group>
      <FormSheet
        open={pasting}
        onOpenChange={setPasting}
        title="Encryption key"
        submit="Use"
        canSubmit={key.trim().length === 16}
        onSubmit={() => {
          void act('/api/notify/enckey', { key: key.trim() }).then((ok) => {
            if (ok) setPasting(false);
          });
        }}
      >
        <Group footer="The 16 characters Bark shows under Push encryption.">
          <Row
            title="Key"
            trailing={
              <TextField
                aria-label="Bark’s key"
                value={key}
                maxLength={16}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setKey(e.target.value);
                }}
              />
            }
          />
        </Group>
      </FormSheet>
    </>
  );
}

/** Linking the signed-in person's iPhone once: install Bark, add this server, paste the key it gives. */
function Linking({ d }: { d: Data }) {
  const act = useAct();
  const wide = useWide();
  const [pasting, setPasting] = useState(false);
  const [key, setKey] = useState('');
  return (
    <>
      <Group
        header="Link your iPhone"
        footer="It pings you when one of your agents asks something or finishes a longer chat. Only your agents, only your phone."
      >
        {!d.barkUp && (
          <Row
            icon={<GlyphTile icon="alert" tone="bad" />}
            title="The push server isn’t answering"
            detail="Ask an admin to check agentlab-bark"
          />
        )}
        <Row
          icon={<GlyphTile icon="forward" />}
          title="1. Install Bark"
          detail="A free app; pings arrive through it"
          chevron
          render={link(APP_STORE)}
        />
        <Row
          icon={<GlyphTile icon="link" />}
          title="2. Add this hub’s server"
          detail={d.barkPublic}
          trailing={
            <Button variant="gray" size="sm" onClick={() => void copyText(d.barkPublic, 'Address copied')}>
              Copy
            </Button>
          }
        />
        <Row
          icon={<GlyphTile icon="key" tone="accent" />}
          title="3. Paste the key Bark gives you"
          variant="action"
          render={press(() => {
            setKey('');
            setPasting(true);
          })}
        />
      </Group>
      {wide && (
        <Stack gap="section" label="On a computer?">
          <Qr text={window.location.href} label="This page, for your iPhone" />
          <Footnote>On a computer? Scan this with your iPhone’s camera to open this page there.</Footnote>
        </Stack>
      )}
      <FormSheet
        open={pasting}
        onOpenChange={setPasting}
        title="Link iPhone"
        submit="Link"
        canSubmit={!!key.trim()}
        onSubmit={() => {
          void act('/api/notify/key', { deviceKey: key.trim() }).then((ok) => {
            if (ok) setPasting(false);
          });
        }}
      >
        <Group footer="Bark lists the new server with a short key under it: tap it, Copy key, paste it here. A test push follows.">
          <Row
            title="Key"
            trailing={
              <TextField
                aria-label="Key from Bark"
                placeholder="Key or address"
                value={key}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setKey(e.target.value);
                }}
              />
            }
          />
        </Group>
      </FormSheet>
    </>
  );
}

/** An admin's pushes about the host itself, each kind on or off; a note follows when it clears. */
function HomelabAlerts({ alerts }: { alerts: Record<AlertKind, boolean> }) {
  const act = useAct();
  return (
    <Group
      header="Homelab alerts"
      footer="Memory short for two minutes, a container restarted, a service down five minutes, this machine’s watchdog restarting it."
    >
      {ALERTS.map(([kind, label]) => (
        <SwitchRow
          key={kind}
          title={label}
          checked={alerts[kind]}
          onCheckedChange={() => void act('/api/notify/alert', { kind })}
        />
      ))}
    </Group>
  );
}
