import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, space, text, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { glyph } from './marks';

// A conversation read like its chat app: a face in the gutter, who and their marks on top, the words, the time at the
// end. One run of one person's messages shares a face. What only the owner saw, or T3 saw, is tinted apart.

const styles = stylex.create({
  thread: {
    display: 'grid',
    paddingBlock: space.md,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    minWidth: 0,
    fontFamily: font.sans,
  },
  day: {
    display: 'grid',
    margin: 0,
    gridTemplateColumns: '1fr auto 1fr',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.lg,
    fontSize: type.footnote,
    fontWeight: 600,
    color: colors.muted,
    '::before': { content: '""', height: 1, backgroundColor: colors.line },
    '::after': { content: '""', height: 1, backgroundColor: colors.line },
  },
  row: {
    display: 'grid',
    gridTemplateColumns: '36px minmax(0, 1fr) auto',
    columnGap: space.md,
    paddingBlock: 2,
    paddingInline: space.lg,
    borderInlineStartWidth: 3,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'transparent',
  },
  first: { paddingTop: space.md },
  ours: { borderInlineStartColor: colors.accent },
  private: { backgroundColor: colors.warnSoft },
  t3: { backgroundColor: colors.infoSoft },
  // as Linear's comments: each its own card, its face and name on top, the words under across the width
  cards: { paddingBlock: 0, backgroundColor: 'transparent', gap: space.md },
  card: {
    display: 'grid',
    gridTemplateColumns: '28px minmax(0, 1fr)',
    gridTemplateAreas: '"face head" "body body"',
    columnGap: space.md,
    rowGap: space.md,
    paddingBlock: space.lg,
    paddingInline: space.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
  },
  cardFace: { gridArea: 'face', alignSelf: 'center', paddingTop: 0 },
  cardHead: {
    gridArea: 'head',
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: space.sm,
    minWidth: 0,
  },
  cardBody: { gridArea: 'body', display: 'grid', gap: space.md, minWidth: 0 },
  cardTime: { color: colors.muted, fontSize: type.footnote, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
  foldRow: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minHeight: { default: 44, [media.desktop]: 32 },
    paddingInline: space.lg,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    borderRadius: radius.sm,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontWeight: 600,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  gutter: { display: 'grid', justifyItems: 'center', alignContent: 'start', paddingTop: 2 },
  body: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: space.xs,
    minWidth: 0,
    fontSize: type.subhead,
    lineHeight: 1.45,
  },
  time: {
    fontSize: type.footnote,
    color: colors.muted,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    paddingTop: 2,
  },
  head: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: space.sm, rowGap: 2, minWidth: 0 },
  name: { fontWeight: 700, overflowWrap: 'anywhere' },
  dim: { color: colors.muted, fontSize: type.footnote, overflowWrap: 'anywhere' },
  tag: {
    paddingInline: space.xs,
    borderRadius: radius.xs,
    backgroundColor: colors.idleSoft,
    color: colors.muted,
    fontSize: text.caption,
    fontWeight: 600,
    letterSpacing: '0.02em',
  },
  seen: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: text.caption, color: colors.muted },
  seenYou: { color: colors.warn },
  seenT3: { color: colors.info },
  gone: { color: colors.muted, fontStyle: 'italic' },
  files: { display: 'flex', flexWrap: 'wrap', gap: space.xs },
  file: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    paddingBlock: 2,
    paddingInline: space.sm,
    borderRadius: radius.xs,
    backgroundColor: colors.idleSoft,
    fontSize: type.footnote,
    overflowWrap: 'anywhere',
  },
  mark: {
    display: 'grid',
    placeItems: 'center',
    width: 28,
    height: 28,
    borderRadius: 999,
    backgroundColor: colors.idleSoft,
    color: colors.muted,
  },
  more: { display: 'grid', justifyItems: 'center', paddingBlock: space.sm },
  timeLink: { color: 'inherit', textDecoration: { default: 'none', ':hover': 'underline' } },
  decided: { display: 'inline-flex', alignItems: 'center', gap: space.xs, fontSize: type.footnote, fontWeight: 600 },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  warn: { color: colors.warn },
  muted: { color: colors.muted },
  // a reply sits in under what it answers
  nested: { paddingInlineStart: { default: 40, [media.desktop]: 56 } },
  nestedCard: { marginInlineStart: { default: space.xl, [media.desktop]: space.huge } },
  foot: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.xs, minWidth: 0 },
  reaction: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    minHeight: { default: 28, [media.coarse]: 32 },
    paddingInline: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  reactionMine: { borderColor: colors.accent, backgroundColor: colors.accentSoft, color: colors.fg },
});

/** The whole conversation, newest at the end. */
export function Thread({ label, cards, children }: { label: string; cards?: boolean; children: ReactNode }) {
  return (
    <section aria-label={label} {...stylex.props(styles.thread, cards && styles.cards)}>
      {children}
    </section>
  );
}

/** "Today", "Monday", "3 Nov": a rule between days. */
export const ThreadDay = ({ children }: { children: ReactNode }) => <p {...stylex.props(styles.day)}>{children}</p>;

/** A row of the thread: `gutter` (a face, a mark, nothing in a run), `head` its top line, its words, `time` at the end.
 * `tint`: the companion's own words, what only you saw, or T3's. */
export function ThreadRow({
  gutter,
  head,
  time,
  timeLink,
  label,
  tint,
  first = true,
  nested,
  card,
  anchor,
  children,
}: {
  gutter?: ReactNode;
  head?: ReactNode;
  time: string;
  timeLink?: string;
  label: string;
  tint?: 'ours' | 'private' | 't3';
  first?: boolean;
  /** A reply, in under what it answers. */
  nested?: boolean;
  /** A comment: its own card, the time after the name. */
  card?: boolean;
  /** Its place on the page, for a link to open at it (#comment-<id>). */
  anchor?: string;
  children?: ReactNode;
}) {
  if (card)
    return (
      <article id={anchor} aria-label={label} {...stylex.props(styles.card, nested && styles.nestedCard)}>
        <div {...stylex.props(styles.gutter, styles.cardFace)}>{gutter}</div>
        <div {...stylex.props(styles.cardHead)}>
          {head && <div {...stylex.props(styles.head)}>{head}</div>}
          {timeLink ? (
            <a href={timeLink} target="_blank" rel="noreferrer" {...stylex.props(styles.cardTime, styles.timeLink)}>
              · {time}
            </a>
          ) : (
            <span {...stylex.props(styles.cardTime)}>· {time}</span>
          )}
        </div>
        <div {...stylex.props(styles.cardBody)}>{children}</div>
      </article>
    );
  return (
    <article
      aria-label={label}
      {...stylex.props(styles.row, first && styles.first, tint && styles[tint], nested && styles.nested)}
    >
      <div {...stylex.props(styles.gutter)}>{gutter}</div>
      <div {...stylex.props(styles.body)}>
        {head && <div {...stylex.props(styles.head)}>{head}</div>}
        {children}
      </div>
      {timeLink ? (
        <a href={timeLink} target="_blank" rel="noreferrer" {...stylex.props(styles.time, styles.timeLink)}>
          {time}
        </a>
      ) : (
        <span {...stylex.props(styles.time)}>{time}</span>
      )}
    </article>
  );
}

/** A run of folded activity, between the first and the last of it: a tap shows it in place. */
export function ThreadFold({ label, onOpen }: { label: string; onOpen: () => void }) {
  return (
    <button type="button" {...stylex.props(styles.foldRow)} onClick={onOpen}>
      <Icon name="down" size={14} />
      {label}
    </button>
  );
}

/** Who wrote it, in a row's head. */
export const ThreadName = ({ children }: { children: ReactNode }) => (
  <span {...stylex.props(styles.name)}>{children}</span>
);

/** A quiet part of a row's head: "→ Riley", "edited". */
export const ThreadDim = ({ children }: { children: ReactNode }) => (
  <span {...stylex.props(styles.dim)}>{children}</span>
);

/** A small mark beside a name: APP on a bot, "side answer", "question". */
export const ThreadTag = ({ children }: { children: ReactNode }) => (
  <span {...stylex.props(styles.tag)}>{children}</span>
);

/** Who saw it: the thread, you alone, or T3. */
export function ThreadSeen({ who, children }: { who: 'thread' | 'you' | 't3' | 'elsewhere'; children: ReactNode }) {
  const icon = { thread: 'chat', you: 'key', t3: 'bot', elsewhere: 'send' }[who];
  return (
    <span {...stylex.props(styles.seen, who === 'you' && styles.seenYou, who === 't3' && styles.seenT3)}>
      <Icon name={icon} size={11} />
      {children}
    </span>
  );
}

/** A message that was deleted. */
export const ThreadGone = ({ children }: { children: ReactNode }) => (
  <span {...stylex.props(styles.gone)}>{children}</span>
);

/** The files on a message, one chip each. */
export function ThreadFiles({ files }: { files: string[] }) {
  if (!files.length) return null;
  return (
    <div {...stylex.props(styles.files)}>
      {files.map((f) => (
        <span key={f} {...stylex.props(styles.file)}>
          <Icon name="folder" size={12} />
          {f}
        </span>
      ))}
    </div>
  );
}

/** An event's glyph in the gutter: an approval, a login, an edit. */
export const ThreadMark = ({ icon }: { icon: string }) => (
  <span aria-hidden {...stylex.props(styles.mark)}>
    <Icon name={glyph(icon)} size={14} />
  </span>
);

/** How an ask was answered, under it: "You approved · 10:02". */
export function ThreadDecided({
  tone,
  icon,
  children,
}: {
  tone: 'ok' | 'bad' | 'warn' | 'muted';
  icon: string;
  children: ReactNode;
}) {
  return (
    <span {...stylex.props(styles.decided, styles[tone])}>
      <Icon name={icon} size={14} />
      {children}
    </span>
  );
}

/** The way to older entries, at the top. */
export const ThreadMore = ({ children }: { children: ReactNode }) => (
  <div {...stylex.props(styles.more)}>{children}</div>
);

/** Under a message: its reactions and what can be done with it (Reply, its menu). */
export const ThreadFoot = ({ children }: { children: ReactNode }) => (
  <div {...stylex.props(styles.foot)}>{children}</div>
);

/** One reaction under a message: its emoji and how many; pressed when it is yours (a press takes it back). */
export function ThreadReaction({
  emoji,
  people,
  mine,
  onPress,
}: {
  emoji: string;
  people: string[];
  mine: boolean;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={mine}
      aria-label={`${emoji} ${people.length}: ${people.join(', ')}`}
      {...stylex.props(styles.reaction, mine && styles.reactionMine)}
      onClick={onPress}
    >
      {emoji} {people.length}
    </button>
  );
}
