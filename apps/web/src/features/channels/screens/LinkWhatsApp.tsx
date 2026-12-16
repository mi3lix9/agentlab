import { useState } from 'react';
import type { WhatsappLink } from '@agentlab/core/hub-companions';
import type { MyChannel } from '@agentlab/core/hub-system';
import { useNow, FieldRow, GlyphTile, Inline, press, Qr, Text, Group, Row } from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { SECOND_MS } from '@/shared/utils/time-units';

const LINKED_DEVICES = 'WhatsApp → Settings → Linked devices → Link a device';

/** The QR code or the code WhatsApp gave, with where to use it; else what went wrong and the two ways to ask. */
function Linking({
  link,
  label,
  intro,
  ask,
}: {
  link: WhatsappLink | null;
  /** The QR code's name: "WhatsApp code to link Scout". */
  label: string;
  intro: string;
  ask: (body: Record<string, string>) => Promise<boolean>;
}) {
  const now = useNow(1000);
  const [byCode, setByCode] = useState(false);
  if (link?.state === 'qr' && link.qr)
    return (
      <>
        <Inline justify="center">
          <Qr image={link.qr} size={200} label={label} />
        </Inline>
        <Group footer="A new code takes its place every minute until your phone is linked. If WhatsApp asks for a passkey or your fingerprint, confirm it on the phone.">
          <Row
            icon={<GlyphTile icon="person" />}
            title="On your phone"
            detail={`${LINKED_DEVICES}, then point it at this code`}
            wrap
          />
        </Group>
      </>
    );
  if (link?.state === 'code' && link.code) {
    const left = link.expires ? (link.expires - now) / SECOND_MS : 0;
    return (
      <Group
        header="Type this code"
        footer="If WhatsApp asks for a passkey or your fingerprint, confirm it on the phone."
      >
        <Row title={<Text variant="title">{link.code}</Text>} />
        <Row
          icon={<GlyphTile icon="person" />}
          title="On this phone"
          detail={`${LINKED_DEVICES} → Link with phone number instead`}
          wrap
        />
        {link.expires ? (
          <Row
            icon={<GlyphTile icon="clock" tone={left > 0 ? 'warn' : 'bad'} />}
            title={
              left > 0 ? `Expires in ${left < 60 ? `${Math.ceil(left)} s` : `${Math.ceil(left / 60)} min`}` : 'Expired'
            }
          />
        ) : null}
      </Group>
    );
  }
  return (
    <>
      {link?.state === 'failed' && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="bad" />}
            title="WhatsApp didn't give a code"
            detail={link.error}
            wrap
          />
        </Group>
      )}
      <Group
        header="Link your phone"
        footer={
          byCode
            ? 'On the phone you use WhatsApp on: you type the code WhatsApp gives in its Linked devices.'
            : 'The QR code is for scanning from another screen; on the phone itself, link with a code.'
        }
      >
        <Row icon={<GlyphTile icon="info" />} title={intro} wrap />
        {byCode ? (
          <FieldRow
            label="Your number, with its country code"
            placeholder="+49 170 1234567"
            button="Get a code"
            onSubmit={(phone) => ask({ phone })}
          />
        ) : (
          <>
            <Row
              icon={<GlyphTile icon="photo" />}
              title="Show a QR code"
              variant="action"
              render={press(() => void ask({}))}
            />
            <Row
              icon={<GlyphTile icon="key" />}
              title="Link with a code"
              variant="action"
              render={press(() => {
                setByCode(true);
              })}
            />
          </>
        )}
      </Group>
    </>
  );
}

/** Link your phone to a WhatsApp channel of yours: the channels service asks its bridge, and the code comes back
 * with the channel (`c.link`) while the page asks every couple of seconds (`onAsked`). */
export function LinkChannel({ c, onAsked }: { c: MyChannel; onAsked: () => void }) {
  const act = useAct();
  const ask = (body: Record<string, string>) =>
    act(`/api/channels/${c.id}/whatsapp-link`, body).then((ok) => {
      if (ok) onAsked();
      return ok;
    });
  return (
    <Linking
      link={c.link}
      label={`WhatsApp code to link ${c.label}`}
      intro={`Link your own WhatsApp number to ${c.label}, so the companions on it answer where they are called by their words.`}
      ask={ask}
    />
  );
}
