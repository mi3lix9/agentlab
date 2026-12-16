import * as stylex from '@stylexjs/stylex';
import { Button, Icon } from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useId, useState, type ReactNode } from 'react';
import { Markdown, SlackText } from './Markdown';

// One decision, decidable where it is: who it is for, the exact text that goes out, why you are asked, then
// Send · Change… · Decline. The only card a list of rows has (DESIGN.md: a card is one decision or one live process).

const styles = stylex.create({
  card: {
    display: 'grid',
    gap: space.lg,
    padding: space.xl,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    minWidth: 0,
    fontFamily: font.sans,
  },
  head: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: space.lg },
  who: { display: 'grid', minWidth: 0 },
  whoLine: {
    fontSize: type.subhead,
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  whyLine: {
    fontSize: type.footnote,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  when: { fontSize: type.footnote, color: colors.muted, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  end: { display: 'inline-flex', alignItems: 'center', gap: space.sm, marginBlock: `calc(-1 * ${space.sm})` },
  title: { margin: 0, fontSize: type.headline, lineHeight: 1.3, fontWeight: 600, textWrap: 'pretty' },
  // the exact words that go out, set apart as a quote
  out: {
    position: 'relative',
    margin: 0,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    fontSize: type.subhead,
    lineHeight: 1.4,
    overflowWrap: 'anywhere',
    maxHeight: '9.8em',
    overflow: 'hidden',
  },
  outOpen: { maxHeight: 'none' },
  // a long quote fades out over its last line until it is opened
  fade: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    height: '2.4em',
    backgroundImage: `linear-gradient(to bottom, transparent, ${colors.sunk})`,
    pointerEvents: 'none',
  },
  outLabel: {
    fontSize: type.groupHeader,
    fontWeight: 600,
    letterSpacing: '0.02em',
    textTransform: 'uppercase',
    color: colors.muted,
  },
  more: {
    justifySelf: 'start',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.accent,
    fontSize: type.subhead,
    cursor: 'pointer',
    minHeight: 28,
  },
  actions: { display: 'flex', alignItems: 'center', gap: space.md, flexWrap: 'wrap' },
  // pushes the decline to the card's far end on a phone, and stays on the first line (its margin takes its gap back),
  // so a decline that wraps starts its own line; on a desktop, where the far end is a long way off, beside the others
  push: {
    display: { default: 'block', [media.desktop]: 'none' },
    flexGrow: 1,
    marginInlineStart: `calc(-1 * ${space.md})`,
  },
  error: { margin: 0, fontSize: type.footnote, color: colors.bad },
  // Change…: one line back to the companion
  change: { display: 'grid', gap: space.sm },
  field: {
    width: '100%',
    boxSizing: 'border-box',
    minHeight: size.touch,
    paddingInline: space.lg,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    color: colors.fg,
    fontFamily: font.sans,
    fontSize: { default: '17px', [media.desktop]: type.body },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  // an answer: a few lines tall, growing as it is typed
  answer: {
    paddingBlock: space.md,
    resize: 'none',
    lineHeight: 1.4,
    fieldSizing: 'content',
    minHeight: '4.6em',
    maxHeight: '40vh',
  },
});

export interface DecisionCardProps {
  /** The avatar or tile of who it is for. */
  mark: ReactNode;
  /** "Scout · for Sara". */
  who: string;
  /** Why you are asked, in a line: "Sara started it in #ask-tech". */
  why?: string;
  when?: string;
  title: string;
  /** The text: what goes out, or with `asks` what is asked. */
  out: string;
  /** `out` is a question put to you: it is labelled "Asks" and the answer is typed right in the card (onSubmitChange). */
  asks?: boolean;
  /** It goes out to Slack, written in Slack's markup: drawn as Slack draws it. Else it is Markdown. */
  slack?: boolean;
  yes: string;
  no: string;
  canChange: boolean;
  state: 'waiting' | 'sending' | 'changing' | 'submitting' | 'failed' | 'other';
  error?: string;
  onSend: () => void;
  onDecline: () => void;
  onChange: () => void;
  onCancelChange: () => void;
  onSubmitChange: (text: string) => void;
  onRetry: () => void;
  /** A desktop shows the keys that decide it. */
  keys?: boolean;
  /** A ••• at the head for what else can be done with it: put it off for later. */
  more?: ReactNode;
  /** Its place on the page, for a link to open at it (#ask). */
  anchor?: string;
}

export function DecisionCard(p: DecisionCardProps) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const field = useId();
  const long = p.out.length > 280 || p.out.split('\n').length > 6;
  const busy = p.state === 'sending' || p.state === 'submitting';
  return (
    <section id={p.anchor} aria-label={`${p.title}, ${p.who}`} {...stylex.props(styles.card)}>
      <div {...stylex.props(styles.head)}>
        {p.mark}
        <div {...stylex.props(styles.who)}>
          <span {...stylex.props(styles.whoLine)}>{p.who}</span>
          {p.why && <span {...stylex.props(styles.whyLine)}>{p.why}</span>}
        </div>
        <span {...stylex.props(styles.end)}>
          {p.when && <span {...stylex.props(styles.when)}>{p.when}</span>}
          {p.more}
        </span>
      </div>
      <h3 {...stylex.props(styles.title)}>{p.title}</h3>
      {p.out && (
        <>
          <span {...stylex.props(styles.outLabel)}>{p.asks ? 'Asks' : 'Goes out'}</span>
          <blockquote {...stylex.props(styles.out, open && styles.outOpen)}>
            {p.slack ? <SlackText text={p.out} /> : <Markdown text={p.out} />}
            {long && !open && <span aria-hidden {...stylex.props(styles.fade)} />}
          </blockquote>
          {long && (
            <button
              type="button"
              {...stylex.props(styles.more)}
              onClick={() => {
                setOpen(!open);
              }}
            >
              {open ? 'Show less' : 'Show all'}
            </button>
          )}
        </>
      )}
      {p.state === 'failed' && p.error && <p {...stylex.props(styles.error)}>{p.error}</p>}
      {p.asks ? (
        <form
          {...stylex.props(styles.change)}
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim() && !busy && p.state !== 'failed') p.onSubmitChange(text.trim());
          }}
        >
          <label htmlFor={field} {...stylex.props(styles.outLabel)}>
            Your answer
          </label>
          <textarea
            id={field}
            enterKeyHint="send"
            maxLength={2000}
            placeholder="Type your answer"
            value={text}
            readOnly={busy}
            onChange={(e) => {
              setText(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
            }}
            {...stylex.props(styles.field, styles.answer)}
          />
          <div {...stylex.props(styles.actions)}>
            {p.state === 'failed' ? (
              <Button variant="filled" onClick={p.onRetry}>
                Try again
              </Button>
            ) : (
              <Button type="submit" variant="filled" loading={busy} disabled={!text.trim()}>
                <Icon name="send" />
                {p.yes || 'Send'}
              </Button>
            )}
            {p.state !== 'failed' && (
              <>
                <span aria-hidden {...stylex.props(styles.push)} />
                <Button variant="destructive" disabled={busy} onClick={p.onDecline}>
                  {p.no || 'Skip'}
                </Button>
              </>
            )}
          </div>
        </form>
      ) : p.state === 'changing' || p.state === 'submitting' ? (
        <form
          {...stylex.props(styles.change)}
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) p.onSubmitChange(text.trim());
          }}
        >
          <label htmlFor={field} {...stylex.props(styles.outLabel)}>
            What to change
          </label>
          <input
            id={field}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is what Change… opened
            autoFocus
            enterKeyHint="send"
            maxLength={500}
            placeholder="Shorter, and mention the release date"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
            {...stylex.props(styles.field)}
          />
          <div {...stylex.props(styles.actions)}>
            <Button type="submit" variant="filled" loading={p.state === 'submitting'} disabled={!text.trim()}>
              Send change
            </Button>
            <Button variant="plain" onClick={p.onCancelChange}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div {...stylex.props(styles.actions)}>
          {p.state === 'failed' ? (
            <Button variant="filled" onClick={p.onRetry}>
              Try again
            </Button>
          ) : (
            <Button variant="filled" loading={busy} onClick={p.onSend} aria-keyshortcuts={p.keys ? 'A' : undefined}>
              <Icon name="send" />
              {p.yes || 'Send'}
            </Button>
          )}
          {p.canChange && p.state !== 'failed' && (
            <Button variant="gray" disabled={busy} onClick={p.onChange} aria-keyshortcuts={p.keys ? 'C' : undefined}>
              Change…
            </Button>
          )}
          {p.state !== 'failed' && (
            <>
              <span aria-hidden {...stylex.props(styles.push)} />
              <Button
                variant="destructive"
                disabled={busy}
                onClick={p.onDecline}
                aria-keyshortcuts={p.keys ? 'D' : undefined}
              >
                {p.no || 'Decline'}
              </Button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
