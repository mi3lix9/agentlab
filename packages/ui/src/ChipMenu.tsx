import * as stylex from '@stylexjs/stylex';
import {
  Button,
  ChipGroup,
  Icon,
  Menu,
  MenuContent,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from 'liquid-glass-ui-sdk';
import { colors } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ComponentProps, ReactNode } from 'react';

// A property of something being made, as a chip that opens its choices: Status, Priority, Board. The chip names the
// pick, so the form reads as a sentence of chips.

export function ChipMenu<V extends string>({
  label,
  icon,
  value,
  options,
  onChange,
}: {
  label: string;
  icon?: string;
  value: V;
  /** `short`: what the chip says once picked, where the label is too long for it. */
  options: { value: V; label: string; short?: string }[];
  onChange: (value: V) => void;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <Menu>
      <MenuTrigger
        variant="gray"
        size="sm"
        aria-label={`${label}: ${current?.label ?? 'none'}`}
        {...stylex.props(chip.snap)}
      >
        {icon && <Icon name={icon} />}
        {current?.short ?? current?.label ?? label}
      </MenuTrigger>
      <MenuContent align="start">
        <MenuRadioGroup
          value={value}
          onValueChange={(v) => {
            const pick = options.find((o) => o.value === v);
            if (pick) onChange(pick.value);
          }}
        >
          {options.map((o) => (
            <MenuRadioItem key={o.value} value={o.value} closeOnSelect>
              {o.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** A chip that turns one thing on or off: "Hand to Sara's agent". */
export function ToggleChip({
  on,
  icon,
  children,
  onChange,
}: {
  on: boolean;
  icon?: string;
  children: string;
  onChange: (on: boolean) => void;
}) {
  return (
    <Button
      variant={on ? 'tinted' : 'gray'}
      size="sm"
      aria-pressed={on}
      onClick={() => {
        onChange(!on);
      }}
      {...stylex.props(chip.snap)}
    >
      {icon && <Icon name={on ? 'check' : icon} />}
      {children}
    </Button>
  );
}

/** A chip that opens its property's sheet: "Priority", "Labels: Bug, UI". `empty`: the property is unset, and its
 * name is quieter. Without `onPress` it only shows the value (a viewer's). */
export function SheetChip({
  icon,
  children,
  empty,
  label,
  onPress,
}: {
  icon?: ReactNode;
  children: string;
  empty?: boolean;
  /** What it reads out, when its words alone don't say which property it is. */
  label?: string;
  onPress?: () => void;
}) {
  return (
    <Button variant="gray" size="sm" aria-label={label} onClick={onPress} {...stylex.props(chip.snap)}>
      {icon}
      <span {...stylex.props(chip.text, empty && chip.empty)}>{children}</span>
    </Button>
  );
}

/** The kit's ChipGroup as one item of a ChipRow: kept whole, so the row scrolls sideways instead of wrapping it. */
export function RowChipGroup(props: ComponentProps<typeof ChipGroup>) {
  return (
    <span {...stylex.props(chip.whole)}>
      <ChipGroup {...props} />
    </span>
  );
}

const chip = stylex.create({
  // where a ChipRow comes to rest
  snap: { scrollSnapAlign: 'start', flexShrink: 0 },
  whole: { flexShrink: 0, scrollSnapAlign: 'start' },
  text: { minWidth: 0, maxWidth: '16em', overflow: 'hidden', textOverflow: 'ellipsis' },
  empty: { color: colors.faint, fontWeight: 500 },
});
