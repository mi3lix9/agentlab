import * as stylex from '@stylexjs/stylex';
import { Button, Dialog, DialogContent, DialogTitle, Icon } from 'liquid-glass-ui-sdk';
import { colors, font, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode, SubmitEvent } from 'react';

// A sheet as a desktop shows it: the kit's centred dialog sized to what it holds, its title and close in the header,
// its actions in a footer at the end. Escape and a press outside close it.

const WIDTHS = { sm: 480, md: 560, lg: 720 };

const styles = stylex.create({
  // solid, as every sheet is: the kit's dialog is glass, so a plain surface fills it under the content
  frame: {
    position: 'relative',
    isolation: 'isolate',
    display: 'grid',
    gap: space.xl,
    minWidth: 0,
    '::before': {
      content: '""',
      position: 'absolute',
      inset: `calc(-1 * ${space.xxxl})`,
      zIndex: -1,
      backgroundColor: colors.raised,
    },
  },
  glyph: { flexShrink: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.md, minWidth: 0, marginBlock: `calc(-1 * ${space.xs})` },
  title: {
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    fontFamily: font.sans,
    fontSize: type.section,
    fontWeight: 700,
    // up to two lines, as on a phone
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
  },
  close: { width: size.touch, height: size.touch, paddingInline: 0, flexShrink: 0 },
  // a long body scrolls under a header and footer that stay
  body: {
    display: 'grid',
    alignContent: 'start',
    gap: space.lg,
    minWidth: 0,
    maxHeight: 'calc(100dvh - 240px)',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // room for the rows' focus rings, which the scroll would clip
    marginInline: `calc(-1 * ${space.xs})`,
    paddingInline: space.xs,
  },
  foot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space.md,
    paddingBlockStart: space.lg,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
});

export function DeskDialog({
  open,
  onOpenChange,
  onClose,
  title,
  width = 'md',
  initialFocus,
  foot,
  onSubmit,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Asked instead of closing (Escape, outside, the close button): a form with something typed asks first. */
  onClose?: () => void;
  title: string;
  width?: keyof typeof WIDTHS;
  /** A selector of what takes the focus first. */
  initialFocus?: string;
  /** The actions at the end of the footer: the secondary first, the primary last. */
  foot?: ReactNode;
  /** The dialog is a form: Enter in a field submits it. */
  onSubmit?: (e: SubmitEvent<HTMLFormElement>) => void;
  children: ReactNode;
}) {
  const close = () => {
    if (onClose) onClose();
    else onOpenChange(false);
  };
  const parts = (
    <>
      <div {...stylex.props(styles.head)}>
        <DialogTitle {...stylex.props(styles.title)}>{title}</DialogTitle>
        <Button
          variant="gray"
          aria-label="Close"
          title="Close"
          data-perf="close-sheet"
          onClick={close}
          {...stylex.props(styles.close)}
        >
          <Icon name="close" size={18} {...stylex.props(styles.glyph)} />
        </Button>
      </div>
      <div {...stylex.props(styles.body)}>{children}</div>
      {foot && <div {...stylex.props(styles.foot)}>{foot}</div>}
    </>
  );
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) onOpenChange(true);
        else close();
      }}
    >
      <DialogContent
        initialFocus={initialFocus}
        data-perf="sheet"
        style={{ width: `min(${WIDTHS[width]}px, calc(100vw - 32px))` }}
      >
        {onSubmit ? (
          <form onSubmit={onSubmit} {...stylex.props(styles.frame)}>
            {parts}
          </form>
        ) : (
          <div {...stylex.props(styles.frame)}>{parts}</div>
        )}
      </DialogContent>
    </Dialog>
  );
}
