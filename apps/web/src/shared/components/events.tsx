import { useState } from 'react';
import type { Event, Tone } from '@agentlab/core/hub-parts';
import { ago, capitalize } from '@/shared/utils/format';
import { Group, Row, GlyphTile, press } from '@agentlab/ui';

interface Kind {
  word: string;
  icon: string;
  tone?: Exclude<Tone, 'idle' | ''>;
}

// each kind is a word and a glyph, so its colour is never the only clue
const KINDS: Record<string, Kind> = {
  sent: { word: 'Sent', icon: 'send', tone: 'ok' },
  received: { word: 'Received', icon: 'inbox' },
  files: { word: 'Files', icon: 'folder', tone: 'ok' },
  finished: { word: 'Done', icon: 'check', tone: 'ok' },
  approved: { word: 'Approved', icon: 'check', tone: 'ok' },
  cleanup: { word: 'Cleanup', icon: 'archive', tone: 'ok' },
  deploy: { word: 'Deploy', icon: 'server' },
  task: { word: 'Task', icon: 'play' },
  private: { word: 'Private', icon: 'shield' },
  live: { word: 'Live', icon: 'bolt', tone: 'info' },
  started: { word: 'Started', icon: 'play', tone: 'info' },
  secret: { word: 'Secret', icon: 'key', tone: 'info' },
  restart: { word: 'Restart', icon: 'restart', tone: 'info' },
  approval: { word: 'Needs you', icon: 'bell', tone: 'warn' },
  retry: { word: 'Retry', icon: 'restart', tone: 'warn' },
  alert: { word: 'Alert', icon: 'alert', tone: 'warn' },
  failed: { word: 'Failed', icon: 'close', tone: 'bad' },
};

const FAILED: Kind = { word: 'Failed', icon: 'close', tone: 'bad' };

export const kindOf = (e: Event): Kind =>
  e.ok === false ? FAILED : (KINDS[e.kind] ?? { word: capitalize(e.kind || 'event'), icon: 'clock' });

/** One event: what happened, its kind and where it came from, and when. */
export function EventRow({ e, source }: { e: Event; source?: boolean }) {
  const kind = kindOf(e);
  const about = [kind.word, source && e.source, e.detail].filter(Boolean).join(' · ');
  return (
    <Row
      icon={<GlyphTile icon={kind.icon} tone={kind.tone} />}
      title={e.to ? `${e.title} → ${e.to}` : e.title}
      detail={about}
      value={ago(e.at)}
    />
  );
}

const PAGE = 8;

/** A group of events, newest first, eight at a time with "Show more". */
export function EventGroup({
  header,
  footer,
  events,
  source,
}: {
  header: string;
  footer?: string;
  events: Event[];
  source?: boolean;
}) {
  const [shown, setShown] = useState(PAGE);
  if (!events.length) return null;
  return (
    <Group header={header} footer={footer}>
      {events.slice(0, shown).map((e, i) => (
        <EventRow key={`${e.at}-${i}`} e={e} source={source} />
      ))}
      {events.length > shown && (
        <Row
          title={`Show ${Math.min(PAGE, events.length - shown)} more`}
          variant="action"
          render={press(() => {
            setShown((n) => n + PAGE);
          })}
        />
      )}
    </Group>
  );
}
