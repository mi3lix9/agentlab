import * as stylex from '@stylexjs/stylex';
import { colors, space, text } from 'liquid-glass-ui-sdk/tokens.stylex';

// A journey's stages in a line, one row of a Group: each a dot on a track (done filled, the current one ringed, one
// that only partly went well in the warning colour, a failed one in the bad colour), its name under it, the time it was
// reached and a short word under that. Names wrap on a narrow phone rather than shrink.

type StageState = 'done' | 'now' | 'next' | 'warn' | 'bad';

interface Stage {
  label: string;
  time: string; // when it was reached, '' not yet
  note?: string; // a word under it ("approved · checks pass")
  noteTone?: 'bad' | 'warn';
  state: StageState;
}

const SAY: Record<StageState, string> = {
  done: 'done',
  now: 'now',
  next: 'not yet',
  warn: 'partly',
  bad: 'went wrong',
};

const DOT = 12;

const styles = stylex.create({
  item: {
    position: 'relative',
    listStyle: 'none',
    paddingBlock: space.lg,
    paddingInline: space.sm,
    '::after': {
      content: '""',
      position: 'absolute',
      bottom: 0,
      right: 0,
      left: 'var(--row-inset, 16px)',
      height: 1,
      backgroundColor: colors.separator,
      transform: 'scaleY(0.5)',
      transformOrigin: '0 100%',
    },
  },
  // each column at least its longest word, so a name never breaks inside one
  track: {
    display: 'grid',
    gridAutoColumns: 'minmax(min-content, 1fr)',
    gridAutoFlow: 'column',
    margin: 0,
    padding: 0,
  },
  stage: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space.xxs,
    paddingInline: space.xs,
    listStyle: 'none',
    textAlign: 'center',
  },
  // the track either side of the dot, to the column's edge: whole however wide the columns are
  before: {
    position: 'absolute',
    top: DOT / 2 - 1,
    left: 0,
    right: `calc(50% + ${DOT / 2 + 3}px)`,
    height: 2,
    backgroundColor: colors.line,
  },
  after: {
    position: 'absolute',
    top: DOT / 2 - 1,
    left: `calc(50% + ${DOT / 2 + 3}px)`,
    right: 0,
    height: 2,
    backgroundColor: colors.line,
  },
  reached: { backgroundColor: colors.ok },
  dot: {
    boxSizing: 'border-box',
    width: DOT,
    height: DOT,
    flexShrink: 0,
    marginBottom: space.xs,
    borderRadius: '50%',
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  done: { borderColor: colors.ok, backgroundColor: colors.ok },
  now: { borderColor: colors.accent, boxShadow: `inset 0 0 0 2px ${colors.panel}, inset 0 0 0 6px ${colors.accent}` },
  warn: { borderColor: colors.warn, backgroundColor: colors.warn },
  bad: { borderColor: colors.bad, backgroundColor: colors.bad },
  label: {
    color: colors.fg,
    fontSize: text.caption,
    fontWeight: 600,
    lineHeight: 1.25,
  },
  later: { color: colors.muted, fontWeight: 500 },
  small: { color: colors.muted, fontSize: text.caption, lineHeight: 1.25, fontVariantNumeric: 'tabular-nums' },
  noteBad: { color: colors.bad },
  noteWarn: { color: colors.warn },
  hidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
});

export function StageTrack({ stages, label }: { stages: Stage[]; label: string }) {
  return (
    <li {...stylex.props(styles.item)}>
      <ol aria-label={label} {...stylex.props(styles.track)}>
        {stages.map((s, i) => {
          const next = stages[i + 1];
          return (
            <li key={s.label} aria-current={s.state === 'now' ? 'step' : undefined} {...stylex.props(styles.stage)}>
              {i > 0 && <span aria-hidden {...stylex.props(styles.before, s.state !== 'next' && styles.reached)} />}
              {next && <span aria-hidden {...stylex.props(styles.after, next.state !== 'next' && styles.reached)} />}
              <span aria-hidden {...stylex.props(styles.dot, s.state !== 'next' && styles[s.state])} />
              <span {...stylex.props(styles.label, s.state === 'next' && styles.later)}>{s.label}</span>
              <span {...stylex.props(styles.hidden)}>{`, ${SAY[s.state]}${s.time || s.note ? ', ' : ''}`}</span>
              {s.time && <span {...stylex.props(styles.small)}>{s.time}</span>}
              {s.note && (
                <span
                  {...stylex.props(
                    styles.small,
                    s.noteTone === 'bad' && styles.noteBad,
                    s.noteTone === 'warn' && styles.noteWarn,
                  )}
                >
                  {s.note}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </li>
  );
}
