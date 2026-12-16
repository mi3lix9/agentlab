import * as stylex from '@stylexjs/stylex';
import { Button, Icon, Switch, Toolbar, ToolbarButton } from 'liquid-glass-ui-sdk';
import { colors, font, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';

// What the kit's FullSheet and a phone's pinned composer write with: the send circle, the formatting keys over the
// keyboard, and a desktop compose dialog's last line.

const styles = stylex.create({
  // a round button: the send circle
  round: { width: size.touch, height: size.touch, paddingInline: 0 },
  // the arrow keeps its size, whatever padding the button's size gives
  arrow: { flexShrink: 0 },
  // a row that scrolls sideways under a thumb, its scrollbar hidden as iOS's
  keys: {
    display: 'flex',
    alignItems: 'center',
    gap: space.xs,
    minWidth: 0,
    overflowX: 'auto',
    overscrollBehaviorX: 'contain',
    scrollbarWidth: 'none',
    marginInline: `calc(-1 * ${space.lg})`,
    paddingInline: space.lg,
    paddingBlock: 3,
    color: colors.muted,
  },
  // the kit's ScrollRow, stopping only with a chip whole at its start
  chips: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minWidth: 0,
    margin: 0,
    marginInline: `calc(-1 * ${space.lg})`,
    padding: 0,
    paddingInline: space.lg,
    // room for a focus ring, which the sideways scroll would clip
    paddingBlock: 3,
    borderWidth: 0,
    overflowX: 'auto',
    overscrollBehaviorX: 'contain',
    scrollbarWidth: 'none',
    scrollSnapType: 'x mandatory',
    scrollPaddingInline: space.lg,
  },
  chipsWrap: { flexWrap: 'wrap', overflowX: 'visible', marginInline: 0, paddingInline: 0, scrollSnapType: 'none' },
  // on a page (a 16px gutter) the row scrolls to the screen's edge, and comes to rest a gutter from it
  chipsBleed: {
    marginInline: `calc(-1 * ${space.xl})`,
    paddingInline: space.xl,
    scrollPaddingInline: space.xl,
  },
  foot: {
    display: 'flex',
    alignItems: 'center',
    gap: space.lg,
    paddingBlockStart: space.xxs,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: type.footnote,
  },
  grow: { flexGrow: 1 },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.sm },
  kbd: {
    display: 'inline-grid',
    placeItems: 'center',
    minWidth: 20,
    height: 20,
    paddingInline: space.xs,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: 11,
    fontWeight: 600,
  },
});

// the send circle's arrow, which the kit's icons don't have
const ArrowUp = () => (
  <svg
    viewBox="0 0 24 24"
    width={20}
    height={20}
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
    focusable="false"
    {...stylex.props(styles.arrow)}
  >
    <path d="M12 19V5M6 11l6-6 6 6" />
  </svg>
);

// a press keeps the text field's focus, and so the keyboard: on the mouse down a touch also sends, as WebKit drops the
// click of a touch whose pointer down was cancelled
const keepFocus = (e: { preventDefault: () => void }) => {
  e.preventDefault();
};

/** The send circle, filled with ↑: a FullSheet's action, a pinned composer's Send. It leaves the keyboard up. */
export function SendButton({
  label,
  disabled,
  busy,
  onClick,
}: {
  label: string;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => unknown;
}) {
  return (
    <Button
      variant="filled"
      aria-label={label}
      title={label}
      disabled={disabled}
      loading={busy}
      onMouseDown={keepFocus}
      onClick={() => void onClick()}
      {...stylex.props(styles.round)}
    >
      <ArrowUp />
    </Button>
  );
}

/** The keys over a keyboard (a mention, lists, code, a quote, a link, a file): one tab stop, arrows between them. */
export function FormatBar<K extends string>({
  keys,
  onPress,
}: {
  keys: readonly { value: K; label: string; icon: string }[];
  onPress: (key: K) => void;
}) {
  return (
    <Toolbar aria-label="Formatting" {...stylex.props(styles.keys)}>
      {keys.map((k) => (
        <ToolbarButton
          key={k.value}
          circle
          size="sm"
          aria-label={k.label}
          title={k.label}
          onMouseDown={keepFocus}
          onClick={() => {
            onPress(k.value);
          }}
        >
          <Icon name={k.icon} />
        </ToolbarButton>
      ))}
    </Toolbar>
  );
}

/** Chips named by `label` in one line that scrolls sideways under a thumb and comes to rest with a chip whole at its
 * start (`wrap`: lines that wrap instead; `bleed`: on a page, not in a sheet). Its chips are the ones that snap
 * (SheetChip, ToggleChip, ChipMenu, RowChipGroup). */
export function ChipRow({
  label,
  wrap,
  bleed,
  children,
}: {
  label: string;
  wrap?: boolean;
  bleed?: boolean;
  children: ReactNode;
}) {
  return (
    <fieldset aria-label={label} {...stylex.props(styles.chips, bleed && styles.chipsBleed, wrap && styles.chipsWrap)}>
      {children}
    </fieldset>
  );
}

/** A desktop compose dialog's last line: a switch for an option ("Create more") at the start, its keys at the end
 * (the last of `keys` is words: "to create"). */
export function ComposeFoot({
  option,
  on,
  onChange,
  keys,
}: {
  option: string;
  on: boolean;
  onChange: (on: boolean) => void;
  keys: readonly string[];
}) {
  return (
    <div {...stylex.props(styles.foot)}>
      <span {...stylex.props(styles.option)}>
        <Switch checked={on} onCheckedChange={onChange} aria-label={option} />
        <span aria-hidden>{option}</span>
      </span>
      <span {...stylex.props(styles.grow)} />
      <span {...stylex.props(styles.option)} aria-hidden>
        {keys.map((k, i) =>
          i < keys.length - 1 ? (
            <kbd key={k} {...stylex.props(styles.kbd)}>
              {k}
            </kbd>
          ) : (
            <span key={k}>{k}</span>
          ),
        )}
      </span>
    </div>
  );
}
