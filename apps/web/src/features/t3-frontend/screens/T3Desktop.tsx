import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { Button, GlyphTile, Group, Mono, Row, useNow, Wraps } from '@agentlab/ui';
import { useT3Desktop } from '@/shared/api/queries';
import { useAct } from '@/shared/hooks/act';
import { CopyButton } from '@/features/t3-frontend/components/CopyButton';
import { buildLook } from '@/features/t3-frontend/utils/look';

// plain lines, not rows to tap: each wraps whole
const STEPS: readonly string[] = [
  '1. In T3 desktop, open View → Use Custom Frontend…',
  '2. Paste the address above',
  '3. Check that the fingerprint T3 shows is the one above, then choose Trust and Use. View → Restore Bundled Frontend undoes it',
];

const HERE = 't3-desktop'; // the card's place on System: the Needs-you row links to /system#t3-desktop

/** "Use in T3 desktop" on System: the address to paste into T3's custom frontend setting, the fingerprint to compare and
 * the build behind it. Nothing where this hub does not serve it. */
export function T3Desktop() {
  const d = useT3Desktop().data;
  const act = useAct();
  const now = useNow(1000);
  const { hash } = useLocation();
  const card = useRef<HTMLDivElement>(null);
  const shown = Boolean(d && (d.state !== 'off' || d.note));
  // a link to the card brings it into view once it is there
  useEffect(() => {
    if (shown && hash === `#${HERE}`) card.current?.scrollIntoView({ block: 'start' });
  }, [shown, hash]);
  if (!d || !shown) return null;
  // this access method cannot serve it: only why
  if (d.state === 'off') {
    return (
      <div id={HERE} ref={card}>
        <Group header="Use in T3 desktop">
          <Row icon={<GlyphTile icon="info" tone="warn" />} title={d.note} wrap />
        </Group>
      </div>
    );
  }
  const look = buildLook(d, now);
  const building = d.state === 'building';
  const sha = d.fingerprint; // a hash, so an identifier
  const identifier = d.url; // an address, so an identifier
  return (
    <div id={HERE} ref={card}>
      <Group
        header="Use in T3 desktop"
        footer="The T3 app you already use, with Docket, Agents, Companions and the rest of this hub inside it. On Windows and Linux, press Alt to show its menu."
      >
        <Row
          icon={<GlyphTile icon="link" />}
          title={
            <Wraps>
              <Mono>{identifier}</Mono>
            </Wraps>
          }
          detail="Address"
          wrap
          trailing={<CopyButton text={d.url} label="Copy address" said="Address copied" />}
        />
        <Row
          icon={<GlyphTile icon="key" />}
          title={sha ? <Mono>{sha}</Mono> : 'Made with the first build'}
          detail="Fingerprint"
          trailing={sha ? <CopyButton text={sha} label="Copy fingerprint" said="Fingerprint copied" /> : undefined}
          wrap
        />
        {STEPS.map((step) => (
          <Row key={step} title={step} wrap />
        ))}
        <Row
          icon={<GlyphTile icon={look.icon} tone={look.tone} />}
          title={look.title}
          detail={look.detail}
          trailing={
            d.canRebuild ? (
              <Button
                variant="gray"
                size="sm"
                disabled={building}
                onClick={() => void act('/api/t3-frontend/build', {}, { quiet: true })}
              >
                {building ? 'Building…' : 'Rebuild'}
              </Button>
            ) : undefined
          }
        />
        {d.note && <Row icon={<GlyphTile icon="info" tone="warn" />} title={d.note} wrap />}
        {d.error && <Row icon={<GlyphTile icon="info" tone="warn" />} title={d.error} wrap />}
      </Group>
    </div>
  );
}
