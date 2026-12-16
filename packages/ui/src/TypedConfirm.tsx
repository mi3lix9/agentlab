import * as stylex from '@stylexjs/stylex';
import {
  Button,
  Dialog,
  DialogActions,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from 'liquid-glass-ui-sdk';
import { space } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useState } from 'react';
import { useWide } from './hooks/useMedia';
import { FormSheet } from './FormSheet';
import { TextField } from './fields';
import { Stack, Text } from './layout';

// Asks before something that can't be undone and takes a lot with it: the person types its name to go on. On a phone
// a sheet that rides above the keyboard; on a desktop a centred dialog sized to what it says.

const styles = stylex.create({
  form: { display: 'grid', gap: space.lg },
});

export function TypedConfirm({
  open,
  onOpenChange,
  title,
  text,
  word,
  field,
  action,
  accepts = (typed) => typed.trim().toLowerCase() === word.toLowerCase(),
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** What goes, a sentence each. */
  text: string[];
  /** What to type: shown as the field's placeholder and in the line under it. */
  word: string;
  /** The field's name: "Board key". */
  field: string;
  /** The red button's verb: "Delete". */
  action: string;
  accepts?: (typed: string) => boolean;
  busy?: boolean;
  onConfirm: (typed: string) => void;
}) {
  const wide = useWide();
  const [typed, setTyped] = useState('');
  const ok = accepts(typed);
  const change = (o: boolean) => {
    if (!o) setTyped('');
    onOpenChange(o);
  };
  const entry = (
    <Stack gap="tight">
      <TextField
        aria-label={field}
        value={typed}
        placeholder={word}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="done"
        onChange={(e) => {
          setTyped(e.target.value);
        }}
      />
      <Text variant="footnote" tone="muted">{`Type ${word} to go on.`}</Text>
    </Stack>
  );
  if (!wide) {
    return (
      <FormSheet
        open={open}
        onOpenChange={change}
        title={title}
        submit={action}
        danger
        canSubmit={ok}
        busy={busy}
        onSubmit={() => {
          onConfirm(typed);
        }}
      >
        <Stack gap="tight">
          {text.map((line) => (
            <Text key={line} variant="subhead" tone="muted">
              {line}
            </Text>
          ))}
        </Stack>
        {entry}
      </FormSheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent initialFocus="input">
        <form
          {...stylex.props(styles.form)}
          onSubmit={(e) => {
            e.preventDefault();
            if (ok && !busy) onConfirm(typed);
          }}
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{text.join(' ')}</DialogDescription>
          {entry}
          <DialogActions>
            <DialogClose>Cancel</DialogClose>
            <Button type="submit" variant="danger" disabled={!ok} loading={busy}>
              {action}
            </Button>
          </DialogActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}
