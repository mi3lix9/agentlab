import * as stylex from '@stylexjs/stylex';
import { Button, Footnote, GroupHeader } from 'liquid-glass-ui-sdk';
import { colors, font, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { PageSheet } from './PageSheet';

// Program output as the program wrote it: logs, a job's output, a config file. Mono, wrapped, newest at the bottom.

const styles = stylex.create({
  pre: {
    margin: 0,
    minWidth: 0,
    maxHeight: '62dvh',
    overflow: 'auto',
    padding: space.lg,
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    color: colors.fg,
    fontFamily: font.mono,
    fontSize: type.footnote,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  quiet: { color: colors.muted },
  block: { display: 'grid', gap: space.md, minWidth: 0 },
  meta: { color: colors.muted, fontFamily: font.sans, fontSize: type.footnote },
  actions: { display: 'flex', gap: space.md, justifyContent: 'flex-end' },
  // one command a line, as typed: a long one scrolls sideways rather than breaking inside a flag
  command: { maxHeight: 'none', overflowX: 'auto', overflowY: 'hidden', whiteSpace: 'pre', overflowWrap: 'normal' },
  // one command to read whole before running it: wrapped at spaces first, then anywhere in a long address
  wrapped: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflowX: 'hidden' },
  // the gray pill sits too close to a dark sheet's own colour to show: a line-coloured one shows in both themes
  copy: { backgroundColor: colors.line },
  copyHead: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'end',
    gap: space.md,
  },
});

/** Commands to paste into a terminal, under a caption with Copy (what `onCopy` gets is the text exactly as shown) and
 * an optional footnote, laid out like a Group. */
export function CopyBlock({
  header,
  footer,
  text,
  wrap,
  onCopy,
}: {
  header: string;
  footer?: ReactNode;
  text: string;
  /** Wrapped to show all of it rather than one line a row. */
  wrap?: boolean;
  onCopy: (text: string) => void;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} {...stylex.props(styles.block)}>
      <div {...stylex.props(styles.copyHead)}>
        <GroupHeader id={id}>{header}</GroupHeader>
        <Button
          variant="gray"
          size="sm"
          {...stylex.props(styles.copy)}
          aria-label={`Copy: ${header}`}
          onClick={() => {
            onCopy(text);
          }}
        >
          Copy
        </Button>
      </div>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must take the keyboard */}
      <pre tabIndex={0} aria-label={header} {...stylex.props(styles.pre, styles.command, wrap && styles.wrapped)}>
        {text}
      </pre>
      {footer && <Footnote>{footer}</Footnote>}
    </section>
  );
}

/** Output text, scrolled to its end whenever it changes. `quiet` while it's a placeholder ("Fetching…"). */
export function Console({ children, quiet, label }: { children: string; quiet?: boolean; label: string }) {
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [children]);
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must take the keyboard
    <pre ref={pre} tabIndex={0} aria-label={label} data-logs {...stylex.props(styles.pre, quiet && styles.quiet)}>
      {children}
    </pre>
  );
}

/** A sheet of output: its name, one line about it, the text, and Refresh. */
export function OutputSheet({
  open,
  onOpenChange,
  title,
  meta,
  text,
  quiet,
  onRefresh,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  meta?: ReactNode;
  text: string;
  quiet?: boolean;
  onRefresh?: () => void;
}) {
  return (
    <PageSheet open={open} onOpenChange={onOpenChange} title={title}>
      <div {...stylex.props(styles.block)}>
        {meta && <div {...stylex.props(styles.meta)}>{meta}</div>}
        <Console label={title} quiet={quiet}>
          {text}
        </Console>
        {onRefresh && (
          <div {...stylex.props(styles.actions)}>
            <Button variant="gray" size="sm" onClick={onRefresh}>
              Refresh
            </Button>
          </div>
        )}
      </div>
    </PageSheet>
  );
}
