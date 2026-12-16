import * as stylex from '@stylexjs/stylex';
import { Button, Sheet, SheetContent, SheetTitle } from 'liquid-glass-ui-sdk';
import { font, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useSyncExternalStore, type ReactNode } from 'react';
import { useWide } from './hooks/useMedia';
import { DeskDialog } from './DeskDialog';

// A sheet that makes something: Cancel · Title · the one filled button, then the form. Solid, not glass (DESIGN.md:
// a form is content), so opening it costs a phone no backdrop filter. A desktop shows it as a dialog, its buttons
// in the footer.

const styles = stylex.create({
  head: {
    display: 'grid',
    gridTemplateColumns: '1fr auto 1fr',
    alignItems: 'center',
    gap: space.md,
    marginInline: `calc(-1 * ${space.md})`,
    paddingBottom: space.sm,
  },
  start: { justifySelf: 'start' },
  end: { justifySelf: 'end' },
  title: { fontFamily: font.sans, fontSize: type.headline, fontWeight: 600, paddingTop: 0 },
  form: { display: 'grid', gap: space.lg, alignContent: 'start' },
});

const viewport = () => (typeof visualViewport === 'object' ? visualViewport : null);

const watchViewport = (changed: () => void) => {
  const v = viewport();
  v?.addEventListener('resize', changed);
  v?.addEventListener('scroll', changed);
  return () => {
    v?.removeEventListener('resize', changed);
    v?.removeEventListener('scroll', changed);
  };
};

// how much of the screen's foot the on-screen keyboard covers: the layout viewport below the visible one
const keyboardCover = () => {
  const v = viewport();
  return v ? Math.max(0, Math.round(document.documentElement.clientHeight - v.offsetTop - v.height)) : 0;
};

export function FormSheet({
  open,
  onOpenChange,
  title,
  submit,
  canSubmit,
  busy,
  danger,
  onSubmit,
  onCancel,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  submit: string;
  canSubmit: boolean;
  busy?: boolean;
  /** The submit removes something for good: red. */
  danger?: boolean;
  onSubmit: () => void;
  /** Asked before closing with something typed: resolve false to stay. */
  onCancel?: () => void;
  children: ReactNode;
}) {
  const wide = useWide();
  const cover = useSyncExternalStore(watchViewport, keyboardCover, () => 0);
  const cancel = () => {
    if (onCancel) onCancel();
    else onOpenChange(false);
  };
  if (wide)
    return (
      <DeskDialog
        open={open}
        onOpenChange={onOpenChange}
        onClose={cancel}
        title={title}
        width="sm"
        initialFocus="textarea, input"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit && !busy) onSubmit();
        }}
        foot={
          <>
            <Button variant="gray" onClick={cancel}>
              Cancel
            </Button>
            <Button type="submit" variant="filled" disabled={!canSubmit} loading={busy}>
              {submit}
            </Button>
          </>
        }
      >
        {children}
      </DeskDialog>
    );
  return (
    <Sheet open={open} onOpenChange={onOpenChange} snapPoints={[1]}>
      {/* with the keyboard up, the whole sheet fits above it: its fields and its button stay in sight */}
      <SheetContent
        material="solid"
        initialFocus="textarea, input"
        data-perf="sheet"
        style={cover ? { height: `calc(100dvh - ${cover}px - 56px)`, marginBottom: cover + 8 } : undefined}
      >
        <form
          {...stylex.props(styles.form)}
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit && !busy) onSubmit();
          }}
        >
          <div {...stylex.props(styles.head)}>
            <span {...stylex.props(styles.start)}>
              <Button variant="plain" data-perf="close-sheet" onClick={cancel}>
                Cancel
              </Button>
            </span>
            <SheetTitle {...stylex.props(styles.title)}>{title}</SheetTitle>
            <span {...stylex.props(styles.end)}>
              <Button
                type="submit"
                variant={danger ? 'danger' : 'filled'}
                size="sm"
                disabled={!canSubmit}
                loading={busy}
              >
                {submit}
              </Button>
            </span>
          </div>
          {children}
        </form>
      </SheetContent>
    </Sheet>
  );
}
