import * as stylex from '@stylexjs/stylex';
import { colors, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { Button } from 'liquid-glass-ui-sdk';
import { forwardRef, useState, type ComponentProps, type ReactNode } from 'react';

// Text entry. 17px on a phone always: iOS zooms into anything smaller.

const styles = stylex.create({
  base: {
    width: '100%',
    boxSizing: 'border-box',
    margin: 0,
    borderWidth: 0,
    color: colors.fg,
    fontFamily: font.sans,
    outline: 'none',
    '::placeholder': { color: colors.faint },
  },
  // a sheet's title line: big, borderless, growing as it wraps
  title: {
    padding: 0,
    resize: 'none',
    backgroundColor: 'transparent',
    fontSize: { default: '22px', [media.desktop]: '20px' },
    fontWeight: 600,
    lineHeight: 1.3,
    fieldSizing: 'content',
    minHeight: '1.3em',
  },
  // the body under it: plain, quiet until typed in
  body: {
    padding: 0,
    resize: 'none',
    backgroundColor: 'transparent',
    fontSize: { default: '17px', [media.desktop]: type.body },
    lineHeight: 1.45,
    fieldSizing: 'content',
    minHeight: '4.4em',
  },
  // a filled well of several lines in a form: padded like a row, two lines tall at rest, growing with what is typed
  area: {
    padding: `${space.lg} ${space.xl}`,
    borderRadius: radius.md,
    // the page's own grey: a sheet and a dialog are white in light, so the panel colour would not show as a well
    backgroundColor: colors.bg,
    fontSize: { default: '17px', [media.desktop]: type.body },
    lineHeight: 1.45,
    resize: 'none',
    fieldSizing: 'content',
    minHeight: `calc(2.9em + 2 * ${space.lg})`,
    maxHeight: `calc(11.6em + 2 * ${space.lg})`,
    overflowY: 'auto',
    boxShadow: {
      default: `inset 0 0 0 1px ${colors.line}`,
      ':focus-visible': {
        default: `inset 0 0 0 2px ${colors.focus}`,
        ':is([aria-invalid="true"])': `inset 0 0 0 2px ${colors.bad}`,
      },
      ':is([aria-invalid="true"])': `inset 0 0 0 2px ${colors.bad}`,
    },
  },
  // a field in a form or a settings group
  field: {
    minHeight: size.touch,
    // at a row's end: narrow enough on a phone to leave its label room, roomier on a desktop
    minWidth: { default: 0, [media.desktop]: 240 },
    paddingInline: space.lg,
    borderRadius: radius.sm,
    backgroundColor: colors.panel,
    fontSize: { default: '17px', [media.desktop]: type.body },
    // inset: a row's clipping never cuts it
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
  },
});

export const TitleField = forwardRef<HTMLTextAreaElement, ComponentProps<'textarea'>>(function TitleField(props, ref) {
  return <textarea ref={ref} rows={1} {...props} {...stylex.props(styles.base, styles.title)} />;
});

export const BodyField = forwardRef<HTMLTextAreaElement, ComponentProps<'textarea'>>(function BodyField(props, ref) {
  return <textarea ref={ref} rows={3} {...props} {...stylex.props(styles.base, styles.body)} />;
});

/** Several lines in a form, as a padded filled well that grows from two lines; `aria-invalid` rings it red. */
export const AreaField = forwardRef<HTMLTextAreaElement, ComponentProps<'textarea'>>(function AreaField(props, ref) {
  return <textarea ref={ref} rows={2} {...props} {...stylex.props(styles.base, styles.area)} />;
});

/** A form field's note under it, as a group's footnote: quiet, or red when it says what is wrong with the field. */
export function FieldNote({ bad, children }: { bad?: boolean; children: ReactNode }) {
  return (
    <p aria-live="polite" {...stylex.props(note.base, bad && note.bad)}>
      {children}
    </p>
  );
}

export const TextField = forwardRef<HTMLInputElement, ComponentProps<'input'>>(function TextField(props, ref) {
  return <input ref={ref} size={10} {...props} {...stylex.props(styles.base, styles.field)} />;
});

const note = stylex.create({
  base: {
    margin: 0,
    paddingInline: space.xl,
    fontFamily: font.sans,
    fontSize: type.footnote,
    lineHeight: 1.38,
    color: colors.muted,
  },
  bad: { color: colors.bad },
});

const row = stylex.create({
  form: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minHeight: size.touch,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
  },
  input: {
    flexGrow: 1,
    minWidth: 0,
    padding: 0,
    backgroundColor: 'transparent',
    fontSize: { default: '17px', [media.desktop]: type.body },
  },
});

/** One line to type or paste into and its button, as a group's single row: a code, an address, a token. */
export function FieldRow({
  label,
  placeholder,
  button,
  onSubmit,
  secret,
}: {
  label: string;
  placeholder?: string;
  button: string;
  onSubmit: (text: string) => unknown;
  secret?: boolean;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      {...stylex.props(row.form)}
      onSubmit={(e) => {
        e.preventDefault();
        const given = text.trim();
        if (!given) return;
        setBusy(true);
        void Promise.resolve(onSubmit(given))
          .then((ok) => {
            if (ok !== false) setText('');
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <input
        aria-label={label}
        value={text}
        placeholder={placeholder}
        type={secret ? 'password' : 'text'}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
        }}
        {...stylex.props(styles.base, row.input)}
      />
      <Button type="submit" variant="tinted" size="sm" loading={busy} disabled={!text.trim()}>
        {button}
      </Button>
    </form>
  );
}

/** A saved value edited in place, as a group's single row: its field fills the row, Save at its end. */
export function SettingRow({
  label,
  value,
  placeholder,
  disabled,
  onChange,
  onSave,
}: {
  label: string;
  value: string;
  placeholder?: string;
  disabled: boolean;
  onChange: (text: string) => void;
  onSave: () => unknown;
}) {
  return (
    <form
      {...stylex.props(row.form)}
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled) void onSave();
      }}
    >
      <input
        aria-label={label}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(e) => {
          onChange(e.target.value);
        }}
        {...stylex.props(styles.base, row.input)}
      />
      <Button type="submit" variant="tinted" size="sm" disabled={disabled}>
        Save
      </Button>
    </form>
  );
}
