import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useState, type ReactNode } from 'react';

// An issue as a page, Linear's way: its title as the heading, its properties as chips under it on a phone (a rail at
// the right on a desktop), then the description, the agent's card and the parts below, each under a small head.

const styles = stylex.create({
  layout: {
    display: 'grid',
    // the body to a reading width, the properties in their own track at the content's end
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [media.desktop]: 'minmax(0, 880px) 272px' },
    justifyContent: 'space-between',
    alignItems: 'start',
    gap: { default: space.xxxl, [media.desktop]: space.huge },
    minWidth: 0,
  },
  main: { display: 'grid', gap: { default: space.xxxl, [media.desktop]: space.xxl }, minWidth: 0 },
  rail: {
    position: 'sticky',
    top: 72,
    display: 'grid',
    gap: space.xl,
    minWidth: 0,
    paddingInlineStart: space.xl,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.line,
  },
  head: { display: 'grid', gap: { default: space.xl, [media.desktop]: space.md }, minWidth: 0 },
  title: {
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    margin: 0,
    paddingBlock: space.xs,
    paddingInline: space.xs,
    marginInline: `calc(-1 * ${space.xs})`,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: 'transparent', ':hover': colors.line, ':focus': colors.focus },
    borderRadius: radius.sm,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.display,
    fontSize: { default: '24px', [media.desktop]: '22px' },
    fontWeight: 600,
    letterSpacing: '-0.01em',
    lineHeight: 1.2,
    resize: 'none',
    // as tall as the title, not a textarea's two rows
    fieldSizing: 'content',
    outline: 'none',
    overflowWrap: 'anywhere',
  },
  titleText: { marginInline: 0, paddingInline: 0, borderWidth: 0 },
  section: { display: 'grid', gap: space.md, minWidth: 0 },
  sectionHead: { display: 'flex', alignItems: 'center', gap: space.md, minHeight: size.touch, minWidth: 0 },
  sectionTitle: {
    margin: 0,
    fontFamily: font.sans,
    fontSize: type.subhead,
    fontWeight: 600,
    color: colors.muted,
  },
  count: { color: colors.faint, fontWeight: 500, fontVariantNumeric: 'tabular-nums' },
  progress: { width: 56, height: 4, borderRadius: 2, backgroundColor: colors.line, overflow: 'hidden' },
  progressFill: (pct: number) => ({ width: `${pct}%`, height: '100%', backgroundColor: colors.ok }),
  grow: { flexGrow: 1 },
  // the agent's card: framed, its actions at its foot
  panel: {
    display: 'grid',
    gap: space.lg,
    padding: { default: space.xl, [media.desktop]: space.lg },
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    minWidth: 0,
  },
  panelHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    margin: 0,
    fontFamily: font.sans,
    fontSize: type.subhead,
    fontWeight: 600,
    color: colors.muted,
  },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space.md, minWidth: 0 },
  // the rail: a faint name beside each value, as Linear's desktop has it
  railGroup: { display: 'grid', gap: space.xxs, minWidth: 0 },
  railRow: {
    display: 'grid',
    gridTemplateColumns: '84px minmax(0, 1fr)',
    alignItems: 'center',
    gap: space.md,
    minHeight: 34,
  },
  railName: { fontFamily: font.sans, fontSize: type.footnote, color: colors.faint },
  railValue: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minWidth: 0,
    minHeight: 30,
    paddingInline: space.sm,
    marginInline: `calc(-1 * ${space.sm})`,
    borderWidth: 0,
    borderRadius: radius.xs,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.fg,
    fontFamily: font.sans,
    fontSize: type.subhead,
    textAlign: 'start',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  railStill: { cursor: 'default', backgroundColor: 'transparent' },
  railText: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  railEmpty: { color: colors.faint },
  railWrap: { flexWrap: 'wrap', paddingBlock: space.xs },
});

/** The page's two parts: the issue, and on a desktop its properties' rail at the right (`rail`). */
export function IssueLayout({ rail, children }: { rail?: ReactNode; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.layout)}>
      <div {...stylex.props(styles.main)}>{children}</div>
      {rail && (
        <aside aria-label="Properties" {...stylex.props(styles.rail)}>
          {rail}
        </aside>
      )}
    </div>
  );
}

/** The issue's head: its title, then what sits right under it (the property chips, a parent). */
export function IssueHead({ children }: { children: ReactNode }) {
  return <div {...stylex.props(styles.head)}>{children}</div>;
}

/** The title as the page's heading, edited in place: saved when it loses focus or on Enter. A viewer's only reads. */
export function IssueTitle({ title, onSave }: { title: string; onSave?: (title: string) => unknown }) {
  const [value, setValue] = useState(title);
  const [was, setWas] = useState(title);
  if (title !== was) {
    setWas(title);
    setValue(title);
  }
  if (!onSave) return <h2 {...stylex.props(styles.title, styles.titleText)}>{title}</h2>;
  const save = () => {
    const next = value.trim();
    if (next && next !== title) void onSave(next);
    else setValue(title);
  };
  return (
    <textarea
      aria-label="Title"
      rows={1}
      value={value}
      spellCheck
      onChange={(e) => {
        setValue(e.target.value.replace(/\n/g, ' '));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={save}
      {...stylex.props(styles.title)}
    />
  );
}

/** A part of the page under a small head (`title`, a count, a progress bar), its action at the head's end. */
export function IssueSection({
  title,
  count,
  done,
  action,
  children,
}: {
  title: string;
  /** How many there are, and with `done` how many of them are done (a bar shows it). */
  count?: number;
  done?: number;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section aria-label={title} {...stylex.props(styles.section)}>
      <div {...stylex.props(styles.sectionHead)}>
        <h3 {...stylex.props(styles.sectionTitle)}>
          {title}
          {count !== undefined && count > 0 && (
            <span {...stylex.props(styles.count)}>{done !== undefined ? ` ${done}/${count}` : ` ${count}`}</span>
          )}
        </h3>
        {count !== undefined && count > 0 && done !== undefined && (
          <span {...stylex.props(styles.progress)} aria-hidden>
            <span {...stylex.props(styles.progressFill((100 * done) / count))} />
          </span>
        )}
        <span {...stylex.props(styles.grow)} />
        {action}
      </div>
      {children}
    </section>
  );
}

/** The agent's card: its head, what it shows (the run's steps, where it stands), and its actions at the foot. */
export function AgentPanel({ label, children, actions }: { label: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section aria-label={label} {...stylex.props(styles.panel)}>
      <h3 {...stylex.props(styles.panelHead)}>
        <Icon name="bot" />
        Agent
      </h3>
      {children}
      {actions && <div {...stylex.props(styles.actions)}>{actions}</div>}
    </section>
  );
}

/** A group of the rail's lines. */
export function RailGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} {...stylex.props(styles.railGroup)}>
      {children}
    </section>
  );
}

/** One of the rail's lines: a property's faint name, then its value, which opens its sheet. */
export function RailRow({
  name,
  icon,
  children,
  empty,
  wrap,
  onPress,
}: {
  name: string;
  icon?: ReactNode;
  children: ReactNode;
  empty?: boolean;
  /** The value is several things (labels) that wrap. */
  wrap?: boolean;
  onPress?: () => void;
}) {
  return (
    <div {...stylex.props(styles.railRow)}>
      <span {...stylex.props(styles.railName)}>{name}</span>
      <button
        type="button"
        aria-label={`${name}: ${typeof children === 'string' ? children : ''}`.replace(/: $/, '')}
        onClick={onPress}
        {...stylex.props(styles.railValue, !onPress && styles.railStill, wrap && styles.railWrap)}
      >
        {icon}
        {typeof children === 'string' ? (
          <span {...stylex.props(styles.railText, empty && styles.railEmpty)}>{children}</span>
        ) : (
          children
        )}
      </button>
    </div>
  );
}
